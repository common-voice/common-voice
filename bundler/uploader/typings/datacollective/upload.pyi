"""Type stubs for datacollective.upload (v0.8.1)."""

from datacollective.upload_utils import UploadState

def upload_dataset_file(
    file_path: str,
    submission_id: str,
    state_path: str | None = ...,
    show_progress: bool = ...,
    enable_logging: bool = ...,
    part_size: int = ...,
    max_workers: int = ...,
) -> UploadState: ...
def upload_sample_file(
    file_path: str,
    submission_id: str,
    state_path: str | None = ...,
    show_progress: bool = ...,
    enable_logging: bool = ...,
    part_size: int = ...,
    max_workers: int = ...,
) -> UploadState: ...
