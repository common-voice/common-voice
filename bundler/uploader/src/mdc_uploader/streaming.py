"""GCS-to-MDC direct streaming upload -- no temp files.

Reads GCS blobs in part-sized chunks via range reads and PUTs each chunk
directly to an MDC presigned URL.  Disk usage is zero.

Parts are read and hashed in order on the calling thread while up to
``max_workers`` of them upload concurrently (the SDK's own design for
``upload_dataset_file``).  Memory per locale is at most ``max_workers + 1``
parts; an optional semaphore shared by all locales caps the parts held in
memory across the whole batch.

Resume is supported via the same UploadState format used by the SDK:
completed part ETags are persisted after each chunk, and on retry only
missing parts are uploaded (all bytes are still read for SHA-256).

Note: uses private datacollective SDK functions (_complete_upload,
_get_presigned_part_url, etc.) -- the SDK has no public streaming API.
Pinned to a fixed version in pyproject.toml; verify signatures on bump.
"""

from __future__ import annotations

import hashlib
import math
import os
import threading
import time
from concurrent.futures import FIRST_COMPLETED, Future, ThreadPoolExecutor, wait
from pathlib import Path
from typing import Any

import datacollective.upload_utils as _dc_upload_utils
from datacollective.api_utils import _get_api_url, _send_api_request
from datacollective.models import UploadPart
from datacollective.upload_utils import (
    DEFAULT_MIME_TYPE,
    UploadState,
    _complete_upload,
    _ensure_part_size_is_valid,
    _extract_etag,
    _get_presigned_part_url,
    _load_upload_state,
    _save_upload_state,
    _storage_session,
    _upload_part_with_retry,
)
from google.cloud import storage as gcs_storage  # type: ignore[import-untyped]

from mdc_uploader.log import logger
from mdc_uploader.progress import format_size


def _initiate_upload_raw(
    submission_id: str,
    filename: str,
    file_size: int,
    mime_type: str = DEFAULT_MIME_TYPE,
) -> dict[str, Any]:
    """Initiate a multipart upload, bypassing the SDK's Pydantic model.

    The SDK's _initiate_upload() validates file_size via a Pydantic model
    whose ``le`` constraint is evaluated at class-definition time.  This
    function sends the same POST but skips client-side validation, so the
    server decides whether the size is acceptable.
    """
    payload = {
        "submissionId": submission_id,
        "filename": filename,
        "fileSize": file_size,
        "mimeType": mime_type,
    }
    url = f"{_get_api_url()}/uploads"
    resp = _send_api_request("POST", url, json_body=payload)
    return dict(resp.json())


def stream_upload_from_gcs(
    bucket_name: str,
    blob_path: str,
    submission_id: str,
    state_path: str,
    part_size: int | None = None,
    locale: str = "",
    max_workers: int = 1,
    part_slots: threading.Semaphore | None = None,
) -> UploadState:
    """Upload a GCS blob to MDC without downloading to disk.

    Reads the blob in ``part_size`` chunks using GCS range reads and PUTs
    each chunk directly to an MDC presigned URL.

    Args:
        bucket_name: GCS bucket name.
        blob_path: Full blob path within the bucket.
        submission_id: MDC submission ID (draft must already exist).
        state_path: Path to persist upload state for resume.
        part_size: Chunk size in bytes.  Resolved at call time from
            ``datacollective.upload_utils.DEFAULT_PART_SIZE`` (256 MB
            after mdc.py override) when *None*.
        locale: Locale code for log tagging (e.g. "en"). When empty,
            derived from the blob filename.
        max_workers: Parts uploaded concurrently for this file.  The next
            part is read while they upload, so up to ``max_workers + 1``
            parts are in memory.
        part_slots: Optional semaphore shared by all concurrent uploads in a
            batch; one slot is held per part in memory (from range read
            until its upload finishes), capping memory across locales.

    Returns:
        Completed UploadState with checksum and all part ETags.
    """
    if part_size is None:
        part_size = _dc_upload_utils.DEFAULT_PART_SIZE
    if max_workers < 1:
        raise ValueError(f"max_workers must be at least 1, got {max_workers}")

    # Log tag: use locale if provided, otherwise extract from blob filename
    tag = locale or os.path.basename(blob_path).split(".")[0]

    client = gcs_storage.Client()
    bucket = client.bucket(bucket_name)
    blob = bucket.blob(blob_path)
    blob.reload()

    file_size = blob.size
    if not file_size or file_size <= 0:
        raise ValueError(f"Blob has no content: gs://{bucket_name}/{blob_path}")
    # Validate part_size vs the SDK's limits (this path bypasses _initiate_upload).
    _ensure_part_size_is_valid(file_size, part_size)

    filename = os.path.basename(blob_path)
    state_file = Path(state_path)

    # -- Resume: load existing state if available ----------------------------
    state = _load_or_resume(state_file, submission_id, filename, file_size,
                            part_size)
    # Use state.partSize for the loop -- it may differ from the requested
    # part_size if the server chose a different value or we resumed from
    # an existing state file.
    effective_part_size = state.partSize
    if effective_part_size <= 0:
        raise ValueError(
            f"Invalid partSize ({effective_part_size}) in upload state -- "
            "corrupt state file or unexpected server response"
        )
    num_parts = int(math.ceil(file_size / effective_part_size))
    parts_done: dict[int, str] = {p.partNumber: p.etag for p in state.parts}

    logger.info(
        "STREAM",
        "[%s] Streaming gs://%s/%s (%s, %d parts of %s, %d in parallel)",
        tag,
        bucket_name,
        blob_path,
        format_size(file_size),
        num_parts,
        format_size(effective_part_size),
        max_workers,
    )
    if parts_done:
        logger.info(
            "STREAM",
            "[%s] Resuming: %d/%d parts already uploaded",
            tag,
            len(parts_done),
            num_parts,
        )

    # -- Part loop -----------------------------------------------------------
    # The calling thread reads and hashes every part in order (the checksum
    # covers the whole file) and is the only one touching parts_done and the
    # state file; worker threads only upload.
    hasher = hashlib.sha256()
    t0 = time.monotonic()
    bytes_uploaded = 0
    # Submitted, not yet recorded: future -> (part number, chunk size)
    pending: dict[Future[str], tuple[int, int]] = {}

    def record(done: set[Future[str]]) -> None:
        nonlocal bytes_uploaded
        for future in done:
            part_number, chunk_len = pending.pop(future)
            # Re-raises the worker's exception with its original type
            parts_done[part_number] = future.result()
            bytes_uploaded += chunk_len
            state.parts = _parts_list(parts_done)
            _save_upload_state(state_file, state)

            elapsed = time.monotonic() - t0
            speed = bytes_uploaded / elapsed if elapsed > 0 else 0
            logger.info(
                "STREAM",
                "[%s] Part %d/%d done (%d/%d, %s uploaded) -- %.1f MB/s",
                tag,
                part_number,
                num_parts,
                len(parts_done),
                num_parts,
                format_size(bytes_uploaded),
                speed / (1024 * 1024),
            )

    # Not a context manager: its __exit__ always waits for running parts.
    executor = ThreadPoolExecutor(
        max_workers=max_workers, thread_name_prefix=f"mdc-stream-{tag}"
    )
    session = _storage_session(max_workers)
    try:
        for part_number in range(1, num_parts + 1):
            start = (part_number - 1) * effective_part_size
            end = min(start + effective_part_size, file_size)
            chunk_len = end - start

            # One slot per part in memory, held until its upload finishes.
            if part_slots is not None:
                part_slots.acquire()  # pylint: disable=consider-using-with
            try:
                # GCS range read -- only this chunk in memory
                chunk = blob.download_as_bytes(start=start, end=end - 1)
                hasher.update(chunk)
                if part_number in parts_done:
                    _release(part_slots)
                    continue
                if len(pending) >= max_workers:
                    done, _ = wait(pending, return_when=FIRST_COMPLETED)
                    record(done)
                future = executor.submit(
                    _upload_one_part, state, part_number, chunk, session
                )
            except BaseException:
                _release(part_slots)
                raise
            # Released when the upload ends, or when it is cancelled unrun.
            future.add_done_callback(lambda _f: _release(part_slots))
            pending[future] = (part_number, chunk_len)
            del chunk  # the executor now holds the only reference

        while pending:
            done, _ = wait(pending, return_when=FIRST_COMPLETED)
            record(done)
        executor.shutdown(wait=True)
    except BaseException as exc:
        # Fail fast: drop queued parts and keep finished ones for resume. On
        # ordinary errors wait for in-flight parts so their ETags are kept;
        # on Ctrl-C return right away.
        executor.shutdown(wait=isinstance(exc, Exception), cancel_futures=True)
        _record_finished(pending, parts_done, state, state_file)
        raise
    finally:
        session.close()

    # -- Complete upload -----------------------------------------------------
    state.checksum = hasher.hexdigest()
    state.parts = _parts_list(parts_done)
    _save_upload_state(state_file, state)

    _complete_upload(
        state.fileUploadId,
        state.uploadId,
        state.parts,
        state.checksum,
        state.submissionId,
        state.isSample,
    )

    elapsed = time.monotonic() - t0
    speed = file_size / elapsed if elapsed > 0 else 0
    logger.info(
        "STREAM",
        "[%s] Upload complete: %s in %.0fs (%.1f MB/s avg), file_upload_id=%s",
        tag,
        format_size(file_size),
        elapsed,
        speed / (1024 * 1024),
        state.fileUploadId,
    )

    return state


def _upload_one_part(
    state: UploadState, part_number: int, chunk: bytes, session: Any
) -> str:
    """Upload one part and return its ETag. Runs on a worker thread.

    The presigned URL is requested right before the PUT: the URLs are
    short-lived.
    """
    presigned = _get_presigned_part_url(
        state.fileUploadId, part_number, state.submissionId, state.isSample
    )
    response = _upload_part_with_retry(presigned.url, chunk, session=session)
    return _extract_etag(response)


def _release(part_slots: threading.Semaphore | None) -> None:
    if part_slots is not None:
        part_slots.release()


def _parts_list(parts_done: dict[int, str]) -> list[UploadPart]:
    return [UploadPart(partNumber=n, etag=e) for n, e in sorted(parts_done.items())]


def _record_finished(
    pending: dict[Future[str], tuple[int, int]],
    parts_done: dict[int, str],
    state: UploadState,
    state_file: Path,
) -> None:
    """After a failure, persist parts that still finished so resume skips them.

    Never raises: the original error must propagate unchanged.
    """
    for future, (part_number, _) in pending.items():
        if future.done() and not future.cancelled() and future.exception() is None:
            parts_done[part_number] = future.result()
    try:
        state.parts = _parts_list(parts_done)
        _save_upload_state(state_file, state)
    except Exception as exc:  # pylint: disable=broad-exception-caught
        logger.warning("STREAM", "Could not persist upload state after failure: %s", exc)


def _load_or_resume(
    state_file: Path,
    submission_id: str,
    filename: str,
    file_size: int,
    part_size: int,
) -> UploadState:
    """Load existing upload state or initiate a new multipart upload."""
    state = _load_upload_state(state_file)
    if state is not None:
        # Validate that state matches this upload
        if (
            state.submissionId == submission_id
            and state.filename == filename
            and state.fileSize == file_size
        ):
            logger.info("STREAM", "Resuming from state: %s", state_file)
            return state
        logger.warning(
            "STREAM",
            "State file mismatch (submission/file/size) -- starting fresh",
        )

    # Initiate new multipart upload
    logger.info(
        "STREAM",
        "Initiating upload: %s (%s)",
        filename,
        format_size(file_size),
    )
    data = _initiate_upload_raw(submission_id, filename, file_size)
    file_upload_id = str(data.get("fileUploadId", ""))
    upload_id_raw = data.get("uploadId")
    upload_id = upload_id_raw.strip() if isinstance(upload_id_raw, str) else ""
    server_part_size = int(data.get("partSize", 0)) or part_size

    if not file_upload_id:
        raise RuntimeError("Upload initiation did not return fileUploadId")
    # UploadState rejects an empty uploadId (NonEmptyStrModel), as the SDK's own
    # _initiate_upload does: fail with a clear message instead of a ValidationError.
    if not upload_id:
        raise RuntimeError("Upload initiation did not return uploadId")

    state = UploadState(
        submissionId=submission_id,
        fileUploadId=file_upload_id,
        uploadId=upload_id,
        fileSize=file_size,
        partSize=server_part_size,
        filename=filename,
        mimeType=DEFAULT_MIME_TYPE,
        parts=[],
        checksum=None,
    )
    _save_upload_state(state_file, state)
    return state
