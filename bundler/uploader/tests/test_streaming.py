"""Tests for streaming.py -- GCS-to-MDC direct streaming upload."""

from __future__ import annotations

import contextlib
import gc
import hashlib
import json
import threading
import time
from pathlib import Path
from unittest.mock import MagicMock, call, patch

import pytest
from requests import Response
from requests.exceptions import HTTPError

from mdc_uploader import streaming
from mdc_uploader.errors import PartUploadError, RateLimitError, _extract_response_detail
from mdc_uploader.streaming import (
    _initiate_upload_raw,
    _load_or_resume,
    stream_upload_from_gcs,
)


class TestInitiateUploadRaw:
    """Tests for _initiate_upload_raw -- bypasses SDK Pydantic model."""

    @patch("mdc_uploader.streaming._send_api_request", autospec=True)
    @patch("mdc_uploader.streaming._get_api_url", autospec=True, return_value="http://test/api")
    def test_sends_correct_payload(self, _mock_url, mock_req) -> None:
        """Sends submissionId, filename, fileSize, mimeType."""
        mock_resp = MagicMock()
        mock_resp.json.return_value = {
            "fileUploadId": "fup-1",
            "uploadId": "uid-1",
        }
        mock_req.return_value = mock_resp

        result = _initiate_upload_raw("sub-1", "test.tar.gz", 100_000_000)
        assert result["fileUploadId"] == "fup-1"
        mock_req.assert_called_once()
        payload = mock_req.call_args[1]["json_body"]
        assert payload["submissionId"] == "sub-1"
        assert payload["filename"] == "test.tar.gz"
        assert payload["fileSize"] == 100_000_000

    @patch("mdc_uploader.streaming._send_api_request", autospec=True)
    @patch("mdc_uploader.streaming._get_api_url", autospec=True, return_value="http://test/api")
    def test_accepts_over_80gb(self, _mock_url, mock_req) -> None:
        """No client-side rejection for files over 80 GB."""
        mock_resp = MagicMock()
        mock_resp.json.return_value = {
            "fileUploadId": "fup-big",
            "uploadId": "uid-big",
        }
        mock_req.return_value = mock_resp

        # 100 GB -- would fail with SDK's old 80 GB Pydantic limit
        result = _initiate_upload_raw("sub-1", "big.tar.gz", 100_000_000_000)
        assert result["fileUploadId"] == "fup-big"


class TestLoadOrResume:
    """Tests for _load_or_resume -- state loading and initiation."""

    @patch("mdc_uploader.streaming._initiate_upload_raw")
    @patch("mdc_uploader.streaming._save_upload_state", autospec=True)
    def test_fresh_upload_initiates(self, mock_save, mock_init, tmp_path) -> None:
        """No state file -> initiates new upload, cut at the client's part size.

        A partSize in the reply (SDK 0.4's servers sent one) is not read: the
        memory cap counts parts of the size the client chose.
        """
        mock_init.return_value = {
            "fileUploadId": "fup-new",
            "uploadId": "uid-new",
            "partSize": 1024 * 1024 * 1024,
        }

        state = _load_or_resume(
            tmp_path / "state.json", "sub-1", "test.tar.gz", 1000, 256,
        )
        assert state.fileUploadId == "fup-new"
        assert state.submissionId == "sub-1"
        assert state.partSize == 256
        mock_init.assert_called_once()
        mock_save.assert_called_once()

    @pytest.mark.parametrize("upload_id", [None, "", "  "])
    @patch("mdc_uploader.streaming._initiate_upload_raw")
    @patch("mdc_uploader.streaming._save_upload_state", autospec=True)
    def test_missing_upload_id_fails_clearly(
        self, mock_save, mock_init, upload_id, tmp_path,
    ) -> None:
        """UploadState rejects an empty uploadId: fail before building it."""
        mock_init.return_value = {"fileUploadId": "fup-new", "uploadId": upload_id}

        with pytest.raises(RuntimeError, match="did not return uploadId"):
            _load_or_resume(tmp_path / "state.json", "sub-1", "test.tar.gz", 1000, 256)
        mock_save.assert_not_called()

    @pytest.mark.parametrize(
        "mismatch",
        [{"submissionId": "sub-WRONG"}, {"fileSize": 999}, {"partSize": 512}],
        ids=["submission", "size", "part-size"],
    )
    @patch("mdc_uploader.streaming._initiate_upload_raw")
    @patch("mdc_uploader.streaming._save_upload_state", autospec=True)
    def test_mismatched_state_restarts(self, mock_save, mock_init, mismatch, tmp_path) -> None:
        """A state file for another upload, or cut at another part size, starts fresh."""
        state_file = tmp_path / "state.json"
        state_file.write_text(json.dumps({
            "submissionId": "sub-1",
            "fileUploadId": "fup-old",
            "uploadId": "uid-old",
            "fileSize": 1000,
            "partSize": 256,
            "filename": "test.tar.gz",
            "mimeType": "application/gzip",
            "parts": [],
            "checksum": None,
            **mismatch,
        }))

        mock_init.return_value = {
            "fileUploadId": "fup-fresh",
            "uploadId": "uid-fresh",
        }

        state = _load_or_resume(
            state_file, "sub-1", "test.tar.gz", 1000, 256,
        )
        assert state.fileUploadId == "fup-fresh"
        assert state.partSize == 256
        mock_init.assert_called_once()

    def test_matching_state_resumes(self, tmp_path) -> None:
        """State file matching submission/file/size is reused."""
        state_file = tmp_path / "state.json"
        state_file.write_text(json.dumps({
            "submissionId": "sub-1",
            "fileUploadId": "fup-existing",
            "uploadId": "uid-existing",
            "fileSize": 1000,
            "partSize": 256,
            "filename": "test.tar.gz",
            "mimeType": "application/gzip",
            "parts": [{"partNumber": 1, "etag": "abc"}],
            "checksum": None,
        }))

        state = _load_or_resume(
            state_file, "sub-1", "test.tar.gz", 1000, 256,
        )
        assert state.fileUploadId == "fup-existing"
        assert len(state.parts) == 1


class TestStreamUploadFromGcs:
    """Tests for stream_upload_from_gcs -- the core streaming loop."""

    def _setup_blob(self, data: bytes) -> MagicMock:
        """Create a mock GCS blob with range-read support."""
        blob = MagicMock()
        blob.size = len(data)

        def download_range(start: int, end: int) -> bytes:
            # GCS range reads are inclusive on both ends
            return data[start:end + 1]

        blob.download_as_bytes = MagicMock(side_effect=download_range)
        return blob

    @patch("mdc_uploader.streaming._ensure_part_size_is_valid", autospec=True)
    @patch("mdc_uploader.streaming._complete_upload", autospec=True)
    @patch("mdc_uploader.streaming._extract_etag", autospec=True)
    @patch("mdc_uploader.streaming._upload_part_with_retry", autospec=True)
    @patch("mdc_uploader.streaming._get_presigned_part_url", autospec=True)
    @patch("mdc_uploader.streaming._initiate_upload_raw")
    @patch("mdc_uploader.streaming._save_upload_state", autospec=True)
    @patch("mdc_uploader.streaming.gcs_storage")
    def test_small_file_single_part(
        self, mock_gcs, mock_save, mock_init, mock_presigned,
        mock_put, mock_etag, mock_complete, mock_ensure, tmp_path,
    ) -> None:
        """A file smaller than part_size uploads in one part."""
        data = b"hello world" * 100  # 1100 bytes
        blob = self._setup_blob(data)
        mock_gcs.Client.return_value.bucket.return_value.blob.return_value = blob

        mock_init.return_value = {
            "fileUploadId": "fup-1",
            "uploadId": "uid-1",
        }
        mock_presigned.return_value = MagicMock(url="http://presigned/1")
        mock_put.return_value = MagicMock()
        mock_etag.return_value = "etag-1"

        state = stream_upload_from_gcs(
            bucket_name="test-bucket",
            blob_path="release/test.tar.gz",
            submission_id="sub-1",
            state_path=str(tmp_path / "state.json"),
            part_size=4096,
        )

        assert state.fileUploadId == "fup-1"
        assert state.checksum == hashlib.sha256(data).hexdigest()
        # SDK >= 0.5.7 routes parts and completion by submission (and sample/archive).
        mock_presigned.assert_called_once_with("fup-1", 1, "sub-1", False)
        mock_put.assert_called_once()
        mock_complete.assert_called_once_with(
            "fup-1", "uid-1", state.parts, state.checksum, "sub-1", False,
        )

    @patch("mdc_uploader.streaming._ensure_part_size_is_valid", autospec=True)
    @patch("mdc_uploader.streaming._complete_upload", autospec=True)
    @patch("mdc_uploader.streaming._extract_etag", autospec=True)
    @patch("mdc_uploader.streaming._upload_part_with_retry", autospec=True)
    @patch("mdc_uploader.streaming._get_presigned_part_url", autospec=True)
    @patch("mdc_uploader.streaming._initiate_upload_raw")
    @patch("mdc_uploader.streaming._save_upload_state", autospec=True)
    @patch("mdc_uploader.streaming.gcs_storage")
    def test_multi_part_upload(
        self, mock_gcs, mock_save, mock_init, mock_presigned,
        mock_put, mock_etag, mock_complete, mock_ensure, tmp_path,
    ) -> None:
        """A file larger than part_size splits into multiple parts."""
        data = b"x" * 1000
        blob = self._setup_blob(data)
        mock_gcs.Client.return_value.bucket.return_value.blob.return_value = blob

        mock_init.return_value = {
            "fileUploadId": "fup-m",
            "uploadId": "uid-m",
        }
        mock_presigned.return_value = MagicMock(url="http://presigned")
        mock_put.return_value = MagicMock()
        mock_etag.side_effect = ["etag-1", "etag-2", "etag-3", "etag-4"]

        state = stream_upload_from_gcs(
            bucket_name="test-bucket",
            blob_path="release/test.tar.gz",
            submission_id="sub-1",
            state_path=str(tmp_path / "state.json"),
            part_size=300,
        )

        # ceil(1000/300) = 4 parts
        assert mock_presigned.call_count == 4
        assert mock_put.call_count == 4
        assert state.checksum == hashlib.sha256(data).hexdigest()

    @patch("mdc_uploader.streaming._ensure_part_size_is_valid", autospec=True)
    @patch("mdc_uploader.streaming._complete_upload", autospec=True)
    @patch("mdc_uploader.streaming._extract_etag", autospec=True)
    @patch("mdc_uploader.streaming._upload_part_with_retry", autospec=True)
    @patch("mdc_uploader.streaming._get_presigned_part_url", autospec=True)
    @patch("mdc_uploader.streaming._save_upload_state", autospec=True)
    @patch("mdc_uploader.streaming.gcs_storage")
    def test_resume_skips_uploaded_parts(
        self, mock_gcs, mock_save, mock_presigned,
        mock_put, mock_etag, mock_complete, mock_ensure, tmp_path,
    ) -> None:
        """Resuming skips already-uploaded parts but still reads for hash."""
        data = b"y" * 600
        blob = self._setup_blob(data)
        mock_gcs.Client.return_value.bucket.return_value.blob.return_value = blob

        # Pre-seed state file with part 1 already done
        state_file = tmp_path / "state.json"
        state_file.write_text(json.dumps({
            "submissionId": "sub-1",
            "fileUploadId": "fup-r",
            "uploadId": "uid-r",
            "fileSize": 600,
            "partSize": 300,
            "filename": "test.tar.gz",
            "mimeType": "application/gzip",
            "parts": [{"partNumber": 1, "etag": "etag-done"}],
            "checksum": None,
        }))

        mock_presigned.return_value = MagicMock(url="http://presigned")
        mock_put.return_value = MagicMock()
        mock_etag.return_value = "etag-2"

        state = stream_upload_from_gcs(
            bucket_name="test-bucket",
            blob_path="release/test.tar.gz",
            submission_id="sub-1",
            state_path=str(state_file),
            part_size=300,
        )

        # Part 1 skipped, only part 2 uploaded
        assert mock_presigned.call_count == 1
        # A state file written before SDK 0.8 (no isSample) resumes as an archive upload
        assert state.isSample is False
        mock_presigned.assert_called_once_with("fup-r", 2, "sub-1", False)
        assert mock_put.call_count == 1
        # But hash covers all data
        assert state.checksum == hashlib.sha256(data).hexdigest()

    @patch("mdc_uploader.streaming.gcs_storage")
    def test_empty_blob_raises(self, mock_gcs, tmp_path) -> None:
        """Zero-size blob raises ValueError."""
        blob = MagicMock()
        blob.size = 0
        mock_gcs.Client.return_value.bucket.return_value.blob.return_value = blob

        with pytest.raises(ValueError, match="no content"):
            stream_upload_from_gcs(
                bucket_name="b", blob_path="p",
                submission_id="s",
                state_path=str(tmp_path / "state.json"),
            )

    @patch("mdc_uploader.streaming.gcs_storage")
    def test_invalid_part_size_raises(self, mock_gcs, tmp_path) -> None:
        """A part_size below the SDK minimum is rejected before initiating."""
        blob = self._setup_blob(b"z" * 1000)
        mock_gcs.Client.return_value.bucket.return_value.blob.return_value = blob

        with pytest.raises(ValueError):
            stream_upload_from_gcs(
                bucket_name="b", blob_path="p",
                submission_id="s",
                state_path=str(tmp_path / "state.json"),
                part_size=300,  # < MINIMUM_PART_SIZE (5 MB)
            )


class _CountingSlots(threading.BoundedSemaphore):
    """BoundedSemaphore that records how many slots are held (parts in memory).

    A blocking acquire gives up after 5 s, so a slot leak fails the test
    instead of hanging it.
    """

    def __init__(self, value: int) -> None:
        super().__init__(value)
        self._lock = threading.Lock()
        self.held = 0
        self.peak = 0

    def acquire(self, blocking: bool = True, timeout: float | None = None) -> bool:
        if blocking and timeout is None:
            timeout = 5.0
        ok = super().acquire(blocking, timeout)
        if blocking and not ok:
            raise AssertionError("part slot not released (leak or deadlock)")
        if ok:
            with self._lock:
                self.held += 1
                self.peak = max(self.peak, self.held)
        return ok

    def release(self, n: int = 1) -> None:
        with self._lock:
            self.held -= n
        super().release(n)


class _PartBuffers:
    """Part buffers that report when they are freed.

    ``bytes`` takes no weak reference; a subclass with ``__del__`` does the job
    (CPython frees on the last reference). Install with ``blob.download_as_bytes.side_effect``.
    """

    def __init__(self, data: bytes, part_size: int) -> None:
        self.alive: set[int] = set()
        tracker = self

        class _Buf(bytes):
            part = 0

            def __del__(self) -> None:
                tracker.alive.discard(self.part)

        def download(start: int, end: int) -> bytes:
            buf = _Buf(data[start:end + 1])
            buf.part = start // part_size + 1
            tracker.alive.add(buf.part)
            return buf

        self.download = download


class _BufferBoundSlots(_CountingSlots):
    """Checks the cap's promise at every slot freed, on any thread: no more part
    buffers alive than slots still held. A slot freed while its buffer lives
    is recorded as a breach: (slots still held, parts alive).
    """

    def __init__(self, value: int, buffers: _PartBuffers) -> None:
        super().__init__(value)
        self.buffers = buffers
        self.breaches: list[tuple[int, set[int]]] = []

    def release(self, n: int = 1) -> None:
        with self._lock:
            self.held -= n
            alive = set(self.buffers.alive)
            if len(alive) > self.held:
                self.breaches.append((self.held, alive))
        threading.BoundedSemaphore.release(self, n)


def _put_succeeding_after_retry_like_the_sdk(url, payload, max_retries=3, session=None):
    """Succeeds on its 2nd attempt, as the SDK's PUT does after a dropped connection:
    the 1st attempt's error stays in its frame (``last_exc``), so the payload is held
    in a reference cycle after a success too."""
    last_exc = None
    for attempt in range(1, max_retries + 1):
        try:
            if attempt == 1:
                raise ConnectionError("connection reset")
            return MagicMock(etag=f"etag-{url.rsplit('/', 1)[1]}")
        except ConnectionError as exc:
            last_exc = exc
    raise RuntimeError("unreachable") from last_exc


def _put_rejected_by_storage(url, payload, max_retries=3, session=None):
    """A PUT the storage refuses: requests.HTTPError carrying the response."""
    response = Response()
    response.status_code = 403
    response._content = b"<Error><Code>SignatureDoesNotMatch</Code></Error>"
    raise HTTPError("403 Client Error: Forbidden", response=response)


def _put_failing_like_the_sdk(url, payload, max_retries=3, session=None):
    """Fails as the SDK's PUT does after a refused connection: its frame keeps the
    last error (frame -> error -> traceback -> frame), so the payload is held in
    a reference cycle that only the cycle collector frees."""
    try:
        raise ConnectionError("connection refused")
    except ConnectionError as exc:
        last_exc = exc
    raise RuntimeError(f"Failed to upload part after {max_retries} attempts") from last_exc


class TestParallelParts:
    """max_workers > 1: parts upload concurrently, read and hashed in order."""

    PART = 100

    @pytest.fixture
    def env(self, tmp_path):
        """Patch the SDK edges; uploads sleep briefly so concurrency is observable."""
        data = bytes(range(256)) * 4  # 1024 bytes -> 11 parts of 100
        blob = MagicMock()
        blob.size = len(data)
        lock = threading.Lock()
        # live: uploads running now; held: parts read and not yet uploaded (memory)
        live = {"now": 0, "peak": 0, "held": 0, "held_peak": 0}
        fail_part: dict[str, int | None] = {"n": None}

        def download(start, end):
            with lock:
                live["held"] += 1
                live["held_peak"] = max(live["held_peak"], live["held"])
            return data[start:end + 1]

        blob.download_as_bytes = MagicMock(side_effect=download)

        # A plain function, not a mock: a mock's call records would keep every
        # payload alive, which the worker (rightly) reports against the memory cap.
        put_urls: list[str] = []

        def put(url, chunk, max_retries=3, session=None):
            part = int(url.rsplit("/", 1)[1])
            with lock:
                put_urls.append(url)
                live["now"] += 1
                live["peak"] = max(live["peak"], live["now"])
            try:
                if part == fail_part["n"]:  # fails fast, while earlier parts still run
                    raise RuntimeError(f"PUT failed for part {part}")
                time.sleep(0.03)
                return MagicMock(etag=f"etag-{part}")
            finally:
                with lock:
                    live["now"] -= 1
                    live["held"] -= 1

        with (
            patch("mdc_uploader.streaming.gcs_storage") as gcs,
            patch("mdc_uploader.streaming._ensure_part_size_is_valid", autospec=True),
            patch("mdc_uploader.streaming._initiate_upload_raw") as init,
            patch("mdc_uploader.streaming._get_presigned_part_url", autospec=True) as presigned,
            patch("mdc_uploader.streaming._upload_part_with_retry", new=put),
            patch("mdc_uploader.streaming._extract_etag", autospec=True) as etag,
            patch("mdc_uploader.streaming._complete_upload", autospec=True) as complete,
            # Last in, so a test's own patches are undone before the ones above.
            contextlib.ExitStack() as stack,
        ):
            gcs.Client.return_value.bucket.return_value.blob.return_value = blob
            init.return_value = {"fileUploadId": "fup-p", "uploadId": "uid-p"}
            presigned.side_effect = lambda fid, n, sid, sample: MagicMock(url=f"http://p/{n}")
            etag.side_effect = lambda response: response.etag
            yield {
                "data": data, "blob": blob, "live": live, "fail_part": fail_part,
                "put_urls": put_urls, "stack": stack, "presigned": presigned,
                "complete": complete, "state_path": str(tmp_path / "state.json"),
            }

    def _run(self, env, **kwargs):
        return stream_upload_from_gcs(
            bucket_name="b", blob_path="r/xx.tar.gz", submission_id="sub-p",
            state_path=env["state_path"], part_size=self.PART, **kwargs,
        )

    def test_uploads_concurrently_and_completes_in_order(self, env) -> None:
        state = self._run(env, max_workers=4)

        assert len(env["put_urls"]) == 11
        assert 2 <= env["live"]["peak"] <= 4
        # Checksum covers the whole file in order, whatever order parts finished in.
        assert state.checksum == hashlib.sha256(env["data"]).hexdigest()
        assert [p.partNumber for p in state.parts] == list(range(1, 12))
        assert [p.etag for p in state.parts] == [f"etag-{n}" for n in range(1, 12)]
        env["complete"].assert_called_once_with(
            "fup-p", "uid-p", state.parts, state.checksum, "sub-p", False,
        )

    def test_rate_limited_part_url_is_waited_out(self, env) -> None:
        """A 429 on a part's URL request (one MDC call per part) waits Retry-After in that
        part's worker, then the part and the upload complete: no orphaned draft."""
        limited = {"left": 1}

        def url(fid, n, sid, sample):
            if n == 4 and limited["left"]:
                limited["left"] -= 1
                raise RateLimitError(5)
            return MagicMock(url=f"http://p/{n}")

        env["presigned"].side_effect = url
        sleep = env["stack"].enter_context(patch("mdc_uploader.errors.time.sleep"))

        state = self._run(env, max_workers=4)

        # time.sleep is one function: the fake PUTs' short waits are on it too.
        assert [c for c in sleep.call_args_list if c != call(0.03)] == [call(5.0)]
        assert [p.partNumber for p in state.parts] == list(range(1, 12))
        env["complete"].assert_called_once()

    def test_no_part_is_sent_after_a_failure_is_known(self, env) -> None:
        """Part 2 fails at once while part 1 still uploads; reading part 3 takes long enough
        for the failure to be known. Neither part 3 nor any later part is sent, though
        free workers remain (before: parts 3 and 4 were sent until the pool was full)."""
        env["fail_part"]["n"] = 2
        read = env["blob"].download_as_bytes.side_effect

        def slow_read(start, end):
            if start >= 2 * self.PART:
                time.sleep(0.02)
            return read(start, end)

        env["blob"].download_as_bytes.side_effect = slow_read

        with pytest.raises(RuntimeError, match="part 2"):
            self._run(env, max_workers=4)

        assert sorted(int(u.rsplit("/", 1)[1]) for u in env["put_urls"]) == [1, 2]

    def test_one_worker_never_overlaps_uploads(self, env) -> None:
        self._run(env, max_workers=1)
        assert env["live"]["peak"] == 1

    @pytest.mark.parametrize("workers", [1, 3])
    def test_reads_ahead_at_most_one_part(self, env, workers) -> None:
        """Without a shared cap, memory per locale stays at workers + 1 parts."""
        self._run(env, max_workers=workers)
        assert env["live"]["held_peak"] <= workers + 1

    def test_shared_slots_cap_parts_in_memory(self, env) -> None:
        slots = _CountingSlots(2)
        state = self._run(env, max_workers=4, part_slots=slots)

        assert slots.peak <= 2  # read-ahead part included
        assert env["live"]["peak"] <= 2
        assert slots.held == 0  # every slot given back
        assert len(state.parts) == 11

    def test_failure_keeps_finished_parts_and_releases_slots(self, env) -> None:
        env["fail_part"]["n"] = 3
        slots = _CountingSlots(16)

        # Part 3 fails while parts 1 and 2 are still uploading: they finish
        # after the failure surfaces and must still reach the state file.
        with pytest.raises(RuntimeError, match="part 3"):
            self._run(env, max_workers=3, part_slots=slots)

        env["complete"].assert_not_called()
        # Queued parts were cancelled, yet no slot leaked (other locales share them).
        assert slots.held == 0
        saved = json.loads(Path(env["state_path"]).read_text())
        done = {p["partNumber"] for p in saved["parts"]}
        assert {1, 2} <= done
        assert 3 not in done

    def test_resume_with_workers_uploads_only_missing_parts(self, env) -> None:
        Path(env["state_path"]).write_text(json.dumps({
            "submissionId": "sub-p", "fileUploadId": "fup-p", "uploadId": "uid-p",
            "fileSize": len(env["data"]), "partSize": self.PART,
            "filename": "xx.tar.gz", "mimeType": "application/gzip",
            "parts": [{"partNumber": n, "etag": f"etag-{n}"} for n in (1, 2, 5)],
            "checksum": None,
        }))
        slots = _CountingSlots(8)
        state = self._run(env, max_workers=4, part_slots=slots)

        uploaded = sorted(int(url.rsplit("/", 1)[1]) for url in env["put_urls"])
        assert uploaded == [3, 4, 6, 7, 8, 9, 10, 11]
        assert state.checksum == hashlib.sha256(env["data"]).hexdigest()
        assert slots.held == 0

    def _write_state(self, env, done: list[int]) -> None:
        Path(env["state_path"]).write_text(json.dumps({
            "submissionId": "sub-p", "fileUploadId": "fup-p", "uploadId": "uid-p",
            "fileSize": len(env["data"]), "partSize": self.PART,
            "filename": "xx.tar.gz", "mimeType": "application/gzip",
            "parts": [{"partNumber": n, "etag": f"etag-{n}"} for n in done],
            "checksum": None,
        }))

    def _bound_slots(self, env, value: int, put=None) -> _BufferBoundSlots:
        """Tracked part buffers behind a breach-checking cap; ``put`` replaces the
        fixture's PUT (a plain function too, for the same reason)."""
        buffers = _PartBuffers(env["data"], self.PART)
        env["blob"].download_as_bytes.side_effect = buffers.download
        if put is not None:
            env["stack"].enter_context(
                patch("mdc_uploader.streaming._upload_part_with_retry", new=put)
            )
        return _BufferBoundSlots(value, buffers)

    def test_uploaded_part_buffer_is_freed_before_its_slot(self, env) -> None:
        """A handed-off part's slot goes back only once the worker has let go of
        its buffer -- not when the upload's future completes, which is while the
        executor still holds the work item and its arguments."""
        slots = self._bound_slots(env, 4)

        state = self._run(env, max_workers=3, part_slots=slots)

        assert slots.breaches == []
        assert slots.held == 0
        assert len(state.parts) == 11

    def test_resumed_part_buffer_is_freed_before_its_slot(self, env) -> None:
        """A part already uploaded is read and hashed only: its buffer must be gone
        before its slot is, or the next read holds two parts against a one-part cap."""
        self._write_state(env, list(range(1, 11)))  # only part 11 left to upload
        slots = self._bound_slots(env, 1)

        state = self._run(env, max_workers=1, part_slots=slots)

        assert slots.breaches == []
        assert slots.held == 0
        assert state.checksum == hashlib.sha256(env["data"]).hexdigest()

    def test_error_frees_read_ahead_buffer_before_its_slot(self, env) -> None:
        """Part 1 fails while part 2 is read ahead: part 2's slot goes back to the
        batch only after its buffer is gone -- the error path then waits on
        in-flight uploads, so a live buffer there would outlast its slot."""
        env["fail_part"]["n"] = 1
        slots = self._bound_slots(env, 4)

        with pytest.raises(RuntimeError, match="part 1"):
            self._run(env, max_workers=1, part_slots=slots)

        assert slots.breaches == []
        assert slots.held == 0

    def test_retried_part_buffer_is_freed_before_its_slot(self, env) -> None:
        """A PUT that succeeds after the SDK's own retry leaves the payload in a
        reference cycle: the worker must see that and free it before returning.
        The cycle collector is off, so only the upload code can free it."""
        slots = self._bound_slots(env, 4, put=_put_succeeding_after_retry_like_the_sdk)
        was_enabled = gc.isenabled()
        gc.disable()
        try:
            state = self._run(env, max_workers=3, part_slots=slots)
        finally:
            if was_enabled:
                gc.enable()

        assert slots.breaches == []
        assert slots.held == 0
        assert len(state.parts) == 11

    def test_workers_collect_one_at_a_time(self, env) -> None:
        """gc.collect() does nothing while another thread collects, so a worker's
        collection runs only under the shared lock: one worker at a time."""
        slots = self._bound_slots(env, 4, put=_put_succeeding_after_retry_like_the_sdk)
        held: list[bool] = []

        def collect() -> int:
            held.append(streaming._COLLECT_LOCK.locked())
            return gc_collect()

        gc_collect = gc.collect
        with patch.object(gc, "collect", new=collect):
            self._run(env, max_workers=3, part_slots=slots)

        assert held and all(held)

    def test_collects_only_when_something_else_holds_the_buffer(self, env) -> None:
        """A clean PUT drops its payload by itself: no collection, which would pause
        every upload thread."""
        slots = self._bound_slots(env, 4)
        with patch.object(gc, "collect", wraps=gc.collect) as collect:
            self._run(env, max_workers=3, part_slots=slots)

        collect.assert_not_called()
        assert slots.breaches == []

    def test_storage_refusal_keeps_status_and_body(self, env) -> None:
        """The PUT's error holds the buffer, so it never leaves the worker; its status
        and body do, for the Step 2/4 log line."""
        slots = self._bound_slots(env, 4, put=_put_rejected_by_storage)

        with pytest.raises(PartUploadError) as raised:
            self._run(env, max_workers=1, part_slots=slots)

        err = raised.value
        assert (err.part_number, err.status_code) == (1, 403)
        assert err.response_body == "<Error><Code>SignatureDoesNotMatch</Code></Error>"
        assert str(err) == "Part 1 upload failed: HTTPError: 403 Client Error: Forbidden"
        assert _extract_response_detail(err) == (403, err.response_body)
        assert err.__cause__ is None and err.__context__ is None
        assert slots.breaches == []

    def test_failed_part_buffer_is_freed_before_its_slot(self, env) -> None:
        """A failed PUT's error holds the payload, here in a reference cycle as
        the SDK leaves it: neither the error nor the cycle may keep the buffer
        alive once the part's slot is freed. The cycle collector is off, so only
        the upload code itself can free it."""
        slots = self._bound_slots(env, 4, put=_put_failing_like_the_sdk)
        was_enabled = gc.isenabled()
        gc.disable()
        try:
            with pytest.raises(RuntimeError) as raised:
                self._run(env, max_workers=1, part_slots=slots)
        finally:
            if was_enabled:
                gc.enable()

        assert slots.breaches == []
        assert slots.held == 0
        # Only the error's text leaves the worker; it still says what failed, and why.
        assert str(raised.value) == (
            "Part 1 upload failed: RuntimeError: Failed to upload part after 3 attempts"
            "; caused by ConnectionError: connection refused"
        )

    def test_rejects_zero_workers(self, env) -> None:
        with pytest.raises(ValueError, match="max_workers"):
            self._run(env, max_workers=0)
