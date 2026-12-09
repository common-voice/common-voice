"""Type stubs for datacollective.upload_utils (v0.8.1)."""

from concurrent.futures import Future
from pathlib import Path
from typing import Any

import requests
from datacollective.models import NonEmptyStrModel, UploadPart

UPLOAD_TIMEOUT: tuple[int, int]
MAX_UPLOAD_RETRIES: int
RETRY_BACKOFF_SECONDS: int
DEFAULT_PART_SIZE: int
DEFAULT_MAX_WORKERS: int
DEFAULT_MIME_TYPE: str
STATE_FILE_SUFFIX: str
SAMPLE_STATE_FILE_SUFFIX: str
MINIMUM_PART_SIZE: int
MAX_UPLOAD_PARTS: int
RATE_LIMIT_HINT: str

class UploadSession(NonEmptyStrModel):
    fileUploadId: str
    uploadId: str

class UploadState(NonEmptyStrModel):
    submissionId: str
    fileUploadId: str
    uploadId: str  # non-empty: NonEmptyStrModel rejects ""
    fileSize: int
    partSize: int
    filename: str
    mimeType: str
    parts: list[UploadPart]
    checksum: str | None
    isSample: bool  # 0.8+: absent in older state files -> False
    def __init__(
        self,
        *,
        submissionId: str,
        fileUploadId: str,
        uploadId: str,
        fileSize: int,
        partSize: int,
        filename: str,
        mimeType: str,
        parts: list[UploadPart] = ...,
        checksum: str | None = ...,
        isSample: bool = ...,
    ) -> None: ...

class PresignedPartUrl(NonEmptyStrModel):
    partNumber: int
    url: str

def _ensure_part_size_is_valid(file_size: int, part_size: int) -> None: ...
def _ensure_max_workers_is_valid(max_workers: int) -> None: ...
def _upload_base_url(submission_id: str, is_sample: bool) -> str: ...
def _initiate_upload(
    submission_id: str,
    filename: str,
    file_size: int,
    is_sample: bool = ...,
) -> UploadSession: ...
def _get_presigned_part_url(
    file_upload_id: str,
    part_number: int,
    submission_id: str,
    is_sample: bool = ...,
) -> PresignedPartUrl: ...
def _complete_upload(
    file_upload_id: str,
    upload_id: str | None,
    parts: list[UploadPart],
    checksum: str,
    submission_id: str,
    is_sample: bool = ...,
) -> None: ...
def _load_upload_state(path: Path) -> UploadState | None: ...
def _save_upload_state(path: Path, state: UploadState) -> None: ...
def _default_state_path(file_path: Path, is_sample: bool = ...) -> Path: ...
def _load_or_create_state(
    state_file: Path,
    submission_id: str,
    final_filename: str,
    file_size: int,
    part_size: int,
    is_sample: bool = ...,
) -> UploadState: ...
def _state_matches(
    state: UploadState,
    submission_id: str,
    filename: str,
    file_size: int,
    is_sample: bool = ...,
) -> bool: ...
def _uploaded_bytes(parts_by_number: dict[int, str], file_size: int, part_size: int) -> int: ...
def _init_progress_bar(
    show_progress: bool,
    file_size: int,
    already_uploaded_bytes: int,
) -> Any: ...
def _storage_session(max_workers: int) -> requests.Session: ...
def _upload_single_part(
    file_upload_id: str,
    submission_id: str,
    is_sample: bool,
    part_number: int,
    chunk: bytes,
    session: requests.Session | None = ...,
) -> str: ...
def _record_finished_parts(
    pending: dict[Future[str], tuple[int, int]],
    parts_by_number: dict[int, str],
    state: UploadState,
    state_file: Path,
) -> None: ...
def _upload_parts_and_compute_checksum(
    path: Path,
    state: UploadState,
    parts_by_number: dict[int, str],
    expected_parts: int,
    progress_bar: Any,
    state_file: Path,
    max_workers: int = ...,
) -> tuple[int, str]: ...
def _expected_parts(file_size: int, part_size: int) -> int: ...
def _normalize_parts(state: UploadState) -> dict[int, str]: ...
def _parts_from_mapping(parts_by_number: dict[int, str]) -> list[UploadPart]: ...
def _cleanup_state_file(state_file: Path) -> None: ...
def _upload_part(
    presigned_url: str,
    payload: bytes,
    session: requests.Session | None = ...,
) -> requests.Response: ...
def _resolve_upload_state(
    file_path: str, state_path: str | None, is_sample: bool = ...
) -> tuple[Path, UploadState | None]: ...
def _upload_part_with_retry(
    presigned_url: str,
    payload: bytes,
    max_retries: int = ...,
    session: requests.Session | None = ...,
) -> requests.Response: ...
def _extract_etag(response: requests.Response) -> str: ...
