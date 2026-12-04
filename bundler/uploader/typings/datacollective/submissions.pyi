"""Type stubs for datacollective.submissions (v0.8.1)."""

from typing import Any

from datacollective.models import DatasetSubmission

def create_submission_draft(submission: DatasetSubmission) -> dict[str, Any]: ...
def update_submission(submission_id: str, submission: DatasetSubmission) -> dict[str, Any]: ...
def submit_submission(submission_id: str, submission: DatasetSubmission) -> dict[str, Any]: ...
def create_submission_with_upload(
    file_path: str,
    submission: DatasetSubmission,
    state_path: str | None = ...,
    enable_logging: bool = ...,
    part_size: int = ...,
    sample_file_path: str | None = ...,
    sample_state_path: str | None = ...,
    max_workers: int = ...,
) -> dict[str, Any]: ...
def delete_submission(submission_id: str, enable_logging: bool = ...) -> None: ...
