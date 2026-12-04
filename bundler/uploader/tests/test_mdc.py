"""Tests for mdc.py -- the submission steps, resume, recovery, and their MDC call policy."""

from __future__ import annotations

import threading
from collections.abc import Iterator
from unittest.mock import MagicMock, patch

import pytest
from datacollective import Visibility
from requests import Response
from requests.exceptions import HTTPError

from mdc_uploader.constants import UPLOAD_PART_SIZE
from mdc_uploader.errors import RateLimitError
from mdc_uploader.mdc import (
    UPLOAD_MAX_WORKERS,
    MDCClient,
    OrphanedDraftError,
)
from mdc_uploader.models import Modality, ReleaseSpec


@pytest.fixture(autouse=True)
def no_retry_wait() -> Iterator[MagicMock]:
    """call_mdc waits between attempts; no test here waits for real."""
    with patch("mdc_uploader.errors.time.sleep") as sleep:
        yield sleep


def _make_http_error(status_code: int, body: str) -> HTTPError:
    """Build a requests.HTTPError with a mock Response attached."""
    resp = Response()
    resp.status_code = status_code
    resp._content = body.encode("utf-8")  # noqa: SLF001  # pylint: disable=protected-access
    exc = HTTPError(f"{status_code} Client Error", response=resp)
    return exc


class TestOrphanedDraftError:
    """Tests for enriched OrphanedDraftError."""

    def test_basic_fields(self) -> None:
        """OrphanedDraftError carries submission_id in message."""
        exc = OrphanedDraftError("sub-123", "upload failed")
        assert exc.submission_id == "sub-123"
        assert "sub-123" in str(exc)

    def test_optional_fields_default_none(self) -> None:
        """file_upload_id and response_body default to None."""
        exc = OrphanedDraftError("sub-123", "fail")
        assert exc.file_upload_id is None
        assert exc.response_body is None

    def test_optional_fields_set(self) -> None:
        """file_upload_id and response_body can be set."""
        exc = OrphanedDraftError(
            "sub-123",
            "metadata update failed",
            file_upload_id="upload-456",
            response_body='{"error":"bad locale"}',
        )
        assert exc.file_upload_id == "upload-456"
        assert exc.response_body == '{"error":"bad locale"}'


class TestBuildSubmission:
    """build_submission must set the fields that gate final submission (0.5.2+)."""

    def test_sets_required_final_fields(self) -> None:
        """visibility, showContactInfo and agreeToSubmit are populated."""
        client = MDCClient(api_key="test", api_url="http://test")
        spec = ReleaseSpec(
            release_name="sps-corpus-4.0-2026-06-12",
            modality=Modality.SPS,
            version="4.0",
            date="2026-06-12",
        )
        sub = client.build_submission(
            release_spec=spec,
            english_name="Turkish",
            native_name="Türkçe",
            locale="tr",
            license_name=None,
            datasheet_text="datasheet",
        )
        assert sub.visibility == Visibility.PUBLIC
        assert sub.showContactInfo is True
        assert sub.agreeToSubmit is True


class TestCreateAndUpload:
    """Tests for step-by-step create_and_upload flow."""

    def _client(self) -> MDCClient:
        """Build an MDCClient without real env vars."""
        return MDCClient(api_key="test", api_url="http://test")

    @patch("mdc_uploader.mdc.submit_submission", autospec=True)
    @patch("mdc_uploader.mdc.update_submission", autospec=True)
    @patch("mdc_uploader.mdc.upload_dataset_file", autospec=True)
    @patch("mdc_uploader.mdc.create_submission_draft", autospec=True)
    def test_success_full_flow(
        self, mock_draft, mock_upload, mock_update, mock_submit,
    ) -> None:
        """Full success: all 4 steps complete."""
        mock_draft.return_value = {
            "submission": {"id": "sub-1"},
        }
        mock_upload_state = MagicMock()
        mock_upload_state.fileUploadId = "fup-1"
        mock_upload.return_value = mock_upload_state
        mock_update.return_value = {}
        mock_submit.return_value = {
            "submission": {"status": "submitted"},
        }

        sub_id, ok = self._client().create_and_upload(
            "/fake/file.tar.gz", MagicMock(),
        )
        assert sub_id == "sub-1"
        assert ok is True
        mock_draft.assert_called_once()
        mock_upload.assert_called_once()
        # Parallel parts, pinned explicitly so an SDK default change cannot alter memory use.
        assert mock_upload.call_args.kwargs["max_workers"] == UPLOAD_MAX_WORKERS == 4
        assert mock_upload.call_args.kwargs["part_size"] == UPLOAD_PART_SIZE
        mock_update.assert_called_once()
        mock_submit.assert_called_once()

    @patch("mdc_uploader.mdc.create_submission_draft", autospec=True)
    def test_draft_failure_no_orphan(self, mock_draft) -> None:
        """Draft failure raises directly, no OrphanedDraftError."""
        mock_draft.side_effect = RuntimeError("auth failed")

        with pytest.raises(RuntimeError, match="auth failed"):
            self._client().create_and_upload(
                "/fake/file.tar.gz", MagicMock(),
            )

    @patch("mdc_uploader.mdc.upload_dataset_file", autospec=True)
    @patch("mdc_uploader.mdc.create_submission_draft", autospec=True)
    def test_upload_failure_orphaned_draft(
        self, mock_draft, mock_upload,
    ) -> None:
        """Upload failure raises OrphanedDraftError with submission_id."""
        mock_draft.return_value = {
            "submission": {"id": "sub-2"},
        }
        mock_upload.side_effect = RuntimeError("network error")

        with pytest.raises(OrphanedDraftError) as exc_info:
            self._client().create_and_upload(
                "/fake/file.tar.gz", MagicMock(),
            )
        assert exc_info.value.submission_id == "sub-2"
        assert exc_info.value.file_upload_id is None

    @patch("mdc_uploader.mdc.update_submission", autospec=True)
    @patch("mdc_uploader.mdc.upload_dataset_file", autospec=True)
    @patch("mdc_uploader.mdc.create_submission_draft", autospec=True)
    def test_metadata_400_orphaned_with_ids(
        self, mock_draft, mock_upload, mock_update,
    ) -> None:
        """Metadata update 400 raises OrphanedDraftError with both IDs."""
        mock_draft.return_value = {
            "submission": {"id": "sub-3"},
        }
        mock_upload_state = MagicMock()
        mock_upload_state.fileUploadId = "fup-3"
        mock_upload.return_value = mock_upload_state
        mock_update.side_effect = _make_http_error(
            400, '{"error":"bad locale"}',
        )

        with pytest.raises(OrphanedDraftError) as exc_info:
            self._client().create_and_upload(
                "/fake/file.tar.gz", MagicMock(),
            )
        assert exc_info.value.submission_id == "sub-3"
        assert exc_info.value.file_upload_id == "fup-3"
        assert exc_info.value.response_body == '{"error":"bad locale"}'

    @patch("mdc_uploader.mdc.submit_submission", autospec=True)
    @patch("mdc_uploader.mdc.update_submission", autospec=True)
    @patch("mdc_uploader.mdc.upload_dataset_file", autospec=True)
    @patch("mdc_uploader.mdc.create_submission_draft", autospec=True)
    def test_submit_failure_orphaned_with_ids(
        self, mock_draft, mock_upload, mock_update, mock_submit,
    ) -> None:
        """Submit failure raises OrphanedDraftError with both IDs."""
        mock_draft.return_value = {
            "submission": {"id": "sub-4"},
        }
        mock_upload_state = MagicMock()
        mock_upload_state.fileUploadId = "fup-4"
        mock_upload.return_value = mock_upload_state
        mock_update.return_value = {}
        mock_submit.side_effect = _make_http_error(500, "server error")

        with pytest.raises(OrphanedDraftError) as exc_info:
            self._client().create_and_upload(
                "/fake/file.tar.gz", MagicMock(),
            )
        assert exc_info.value.submission_id == "sub-4"
        assert exc_info.value.file_upload_id == "fup-4"


class TestResumeAndUpload:
    """Tests for resume_and_upload (resume partial multipart upload)."""

    def _client(self) -> MDCClient:
        return MDCClient(api_key="test", api_url="http://test")

    @patch("mdc_uploader.mdc.submit_submission", autospec=True)
    @patch("mdc_uploader.mdc.update_submission", autospec=True)
    @patch("mdc_uploader.mdc.upload_dataset_file", autospec=True)
    def test_success_skips_draft_and_finalizes(
        self, mock_upload, mock_update, mock_submit,
    ) -> None:
        """Resume: skips step 1, uploads with state_path, runs steps 3+4."""
        mock_upload_state = MagicMock()
        mock_upload_state.fileUploadId = "fup-resume"
        mock_upload.return_value = mock_upload_state
        mock_update.return_value = {}
        mock_submit.return_value = {"submission": {"status": "submitted"}}

        sub_id, ok = self._client().resume_and_upload(
            file_path="/fake/file.tar.gz",
            submission=MagicMock(),
            resume_state_path="/state/mdc-upload-fr.json",
            submission_id="sub-existing",
        )

        assert sub_id == "sub-existing"
        assert ok is True
        mock_upload.assert_called_once_with(
            file_path="/fake/file.tar.gz",
            submission_id="sub-existing",
            state_path="/state/mdc-upload-fr.json",
            part_size=UPLOAD_PART_SIZE,
            max_workers=UPLOAD_MAX_WORKERS,
            enable_logging=False,
            show_progress=False,
        )
        mock_update.assert_called_once()
        mock_submit.assert_called_once()

    @patch("mdc_uploader.mdc.upload_dataset_file", autospec=True)
    def test_upload_failure_raises_orphaned_draft(self, mock_upload) -> None:
        """Resume upload failure raises OrphanedDraftError with submission_id."""
        mock_upload.side_effect = RuntimeError("connection lost")

        with pytest.raises(OrphanedDraftError) as exc_info:
            self._client().resume_and_upload(
                file_path="/fake/file.tar.gz",
                submission=MagicMock(),
                resume_state_path="/state/mdc-upload-fr.json",
                submission_id="sub-existing",
            )
        assert exc_info.value.submission_id == "sub-existing"
        assert exc_info.value.file_upload_id is None

    @patch("mdc_uploader.mdc.update_submission", autospec=True)
    @patch("mdc_uploader.mdc.upload_dataset_file", autospec=True)
    def test_metadata_failure_orphaned_with_file_upload_id(
        self, mock_upload, mock_update,
    ) -> None:
        """Resume metadata failure captures file_upload_id."""
        mock_upload_state = MagicMock()
        mock_upload_state.fileUploadId = "fup-resume"
        mock_upload.return_value = mock_upload_state
        mock_update.side_effect = _make_http_error(400, '{"error":"bad"}')

        with pytest.raises(OrphanedDraftError) as exc_info:
            self._client().resume_and_upload(
                file_path="/fake/file.tar.gz",
                submission=MagicMock(),
                resume_state_path="/state/mdc-upload-fr.json",
                submission_id="sub-existing",
            )
        assert exc_info.value.submission_id == "sub-existing"
        assert exc_info.value.file_upload_id == "fup-resume"


class TestRecoverSubmission:
    """Tests for recover_submission (retry from step 3)."""

    def _client(self) -> MDCClient:
        return MDCClient(api_key="test", api_url="http://test")

    @patch("mdc_uploader.mdc.submit_submission", autospec=True)
    @patch("mdc_uploader.mdc.update_submission", autospec=True)
    def test_recovery_success(
        self, mock_update, mock_submit,
    ) -> None:
        """Recovery completes steps 3+4 without re-uploading."""
        mock_update.return_value = {}
        mock_submit.return_value = {
            "submission": {"status": "submitted"},
        }

        sub_id, ok = self._client().recover_submission(
            submission_id="sub-orphan",
            file_upload_id="fup-orphan",
            submission=MagicMock(),
        )
        assert sub_id == "sub-orphan"
        assert ok is True

    @patch("mdc_uploader.mdc.update_submission", autospec=True)
    def test_recovery_metadata_failure(self, mock_update) -> None:
        """Recovery metadata failure raises OrphanedDraftError."""
        mock_update.side_effect = _make_http_error(
            400, '{"error":"still bad"}',
        )

        with pytest.raises(OrphanedDraftError) as exc_info:
            self._client().recover_submission(
                submission_id="sub-orphan",
                file_upload_id="fup-orphan",
                submission=MagicMock(),
            )
        assert exc_info.value.submission_id == "sub-orphan"
        assert exc_info.value.file_upload_id == "fup-orphan"


class TestStreamAndUpload:
    """Tests for stream_and_upload -- draft -> stream -> finalize."""

    def _client(self, verbose: bool = False) -> MDCClient:
        return MDCClient(api_key="test", api_url="http://test", verbose=verbose)

    @patch("mdc_uploader.mdc.submit_submission", autospec=True)
    @patch("mdc_uploader.mdc.update_submission", autospec=True)
    @patch("mdc_uploader.mdc.stream_upload_from_gcs")
    @patch("mdc_uploader.mdc.create_submission_draft", autospec=True)
    def test_success_full_flow(
        self, mock_draft, mock_stream, mock_update, mock_submit,
    ) -> None:
        """Full success: draft -> stream -> metadata -> submit."""
        mock_draft.return_value = {"submission": {"id": "sub-s1"}}
        mock_stream_state = MagicMock()
        mock_stream_state.fileUploadId = "fup-s1"
        mock_stream.return_value = mock_stream_state
        mock_update.return_value = {}
        mock_submit.return_value = {"submission": {"status": "submitted"}}

        slots = threading.BoundedSemaphore(8)
        sub_id, ok = self._client().stream_and_upload(
            bucket_name="my-bucket",
            blob_path="release/test-en.tar.gz",
            submission=MagicMock(),
            state_path="/tmp/state.json",
            max_workers=4,
            part_slots=slots,
        )
        assert sub_id == "sub-s1"
        assert ok is True
        mock_draft.assert_called_once()
        mock_stream.assert_called_once_with(
            bucket_name="my-bucket",
            blob_path="release/test-en.tar.gz",
            submission_id="sub-s1",
            state_path="/tmp/state.json",
            locale="",
            max_workers=4,
            part_slots=slots,
        )
        mock_update.assert_called_once()
        mock_submit.assert_called_once()

    @patch("mdc_uploader.mdc.stream_upload_from_gcs")
    @patch("mdc_uploader.mdc.create_submission_draft", autospec=True)
    def test_stream_failure_orphaned_draft(
        self, mock_draft, mock_stream,
    ) -> None:
        """Stream failure raises OrphanedDraftError."""
        mock_draft.return_value = {"submission": {"id": "sub-s2"}}
        mock_stream.side_effect = RuntimeError("GCS timeout")

        with pytest.raises(OrphanedDraftError) as exc_info:
            self._client().stream_and_upload(
                bucket_name="b", blob_path="p",
                submission=MagicMock(), state_path="/tmp/s.json",
            )
        assert exc_info.value.submission_id == "sub-s2"

    @patch("mdc_uploader.mdc.create_submission_draft", autospec=True)
    def test_draft_failure_no_orphan(self, mock_draft) -> None:
        """Draft failure raises directly, no OrphanedDraftError."""
        mock_draft.side_effect = RuntimeError("auth failed")

        with pytest.raises(RuntimeError, match="auth failed"):
            self._client().stream_and_upload(
                bucket_name="b", blob_path="p",
                submission=MagicMock(), state_path="/tmp/s.json",
            )


class TestVerbosePassthrough:
    """Tests for verbose flag passthrough to SDK."""

    @patch("mdc_uploader.mdc.submit_submission", autospec=True)
    @patch("mdc_uploader.mdc.update_submission", autospec=True)
    @patch("mdc_uploader.mdc.upload_dataset_file", autospec=True)
    @patch("mdc_uploader.mdc.create_submission_draft", autospec=True)
    def test_verbose_true_passed_to_sdk(
        self, mock_draft, mock_upload, mock_update, mock_submit,
    ) -> None:
        """When verbose=True, enable_logging and show_progress are True."""
        mock_draft.return_value = {"submission": {"id": "sub-v"}}
        mock_upload_state = MagicMock()
        mock_upload_state.fileUploadId = "fup-v"
        mock_upload.return_value = mock_upload_state
        mock_update.return_value = {}
        mock_submit.return_value = {"submission": {"status": "submitted"}}

        client = MDCClient(api_key="test", api_url="http://test", verbose=True)
        client.create_and_upload("/fake/file.tar.gz", MagicMock())

        call_kwargs = mock_upload.call_args[1]
        assert call_kwargs["enable_logging"] is True
        assert call_kwargs["show_progress"] is True

    @patch("mdc_uploader.mdc.submit_submission", autospec=True)
    @patch("mdc_uploader.mdc.update_submission", autospec=True)
    @patch("mdc_uploader.mdc.upload_dataset_file", autospec=True)
    @patch("mdc_uploader.mdc.create_submission_draft", autospec=True)
    def test_verbose_false_passed_to_sdk(
        self, mock_draft, mock_upload, mock_update, mock_submit,
    ) -> None:
        """When verbose=False (default), enable_logging and show_progress are False."""
        mock_draft.return_value = {"submission": {"id": "sub-v2"}}
        mock_upload_state = MagicMock()
        mock_upload_state.fileUploadId = "fup-v2"
        mock_upload.return_value = mock_upload_state
        mock_update.return_value = {}
        mock_submit.return_value = {"submission": {"status": "submitted"}}

        client = MDCClient(api_key="test", api_url="http://test")
        client.create_and_upload("/fake/file.tar.gz", MagicMock())

        call_kwargs = mock_upload.call_args[1]
        assert call_kwargs["enable_logging"] is False
        assert call_kwargs["show_progress"] is False


class TestStepRetryPolicy:
    """Every MDC call goes through call_mdc: a 429 is waited out at every step; a dropped
    connection is retried only where repeating the call is safe (the upload resumes from its
    state file, the metadata PATCH is idempotent), never for draft creation or submit."""

    STEPS = (
        "create_submission_draft", "upload_dataset_file", "update_submission", "submit_submission",
    )

    def _run(self, failing: str, error: Exception) -> tuple[dict[str, MagicMock], tuple[str, bool]]:
        mocks: dict[str, MagicMock] = {}
        results = {
            "create_submission_draft": {"submission": {"id": "sub-r"}},
            "upload_dataset_file": MagicMock(fileUploadId="fup-r"),
            "update_submission": {},
            "submit_submission": {"submission": {"status": "submitted"}},
        }
        patches = [patch(f"mdc_uploader.mdc.{name}", autospec=True) for name in self.STEPS]
        for name, p in zip(self.STEPS, patches, strict=True):
            mocks[name] = p.start()
            mocks[name].side_effect = (
                [error, results[name]] if name == failing else [results[name]]
            )
        try:
            client = MDCClient(api_key="t", api_url="http://t")
            out = client.create_and_upload("/f.tar.gz", MagicMock())
        finally:
            for p in patches:
                p.stop()
        return mocks, out

    @pytest.mark.parametrize("step", STEPS)
    def test_a_rate_limit_is_waited_out_at_every_step(
        self, step: str, no_retry_wait: MagicMock
    ) -> None:
        mocks, out = self._run(step, RateLimitError(7))
        assert out == ("sub-r", True)
        assert mocks[step].call_count == 2
        no_retry_wait.assert_called_once_with(7.0)

    @pytest.mark.parametrize("step", ["upload_dataset_file", "update_submission"])
    def test_a_dropped_connection_is_retried_where_repeating_is_safe(
        self, step: str, no_retry_wait: MagicMock
    ) -> None:
        mocks, out = self._run(step, ConnectionError("reset"))
        assert out == ("sub-r", True)
        assert mocks[step].call_count == 2

    def test_a_dropped_connection_on_draft_creation_is_not_repeated(self) -> None:
        with pytest.raises(ConnectionError):
            self._run("create_submission_draft", ConnectionError("reset"))

    def test_a_dropped_connection_on_submit_is_not_repeated(self) -> None:
        with pytest.raises(OrphanedDraftError) as raised:
            self._run("submit_submission", ConnectionError("reset"))
        assert raised.value.file_upload_id == "fup-r"


class TestUploadNewVersion:
    """upload_new_version: one SDK upload under call_mdc (it resumes from its state file)."""

    @patch("mdc_uploader.mdc.upload_dataset_file", autospec=True)
    def test_rate_limit_is_waited_out(
        self, mock_upload: MagicMock, no_retry_wait: MagicMock
    ) -> None:
        mock_upload.side_effect = [RateLimitError(9), MagicMock()]
        client = MDCClient(api_key="t", api_url="http://t")
        assert client.upload_new_version("/f.tar.gz", "sub") is True
        assert mock_upload.call_count == 2
        no_retry_wait.assert_called_once_with(9.0)

    @patch("mdc_uploader.mdc.logger")
    @patch("mdc_uploader.mdc.upload_dataset_file", autospec=True)
    def test_failure_logs_the_response_body(
        self, mock_upload: MagicMock, mock_logger: MagicMock
    ) -> None:
        err = _make_http_error(400, '{"message":"locale br invalid"}')
        mock_upload.side_effect = err
        with pytest.raises(HTTPError) as raised:
            MDCClient(api_key="t", api_url="http://t").upload_new_version("/f.tar.gz", "sub")
        assert raised.value is err
        assert mock_upload.call_count == 1
        logged = str(mock_logger.error.call_args_list)
        assert "Response body" in logged and "locale br invalid" in logged
