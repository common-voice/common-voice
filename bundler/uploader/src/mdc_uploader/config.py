"""Configuration for the MDC uploader."""

from __future__ import annotations

import os
from dataclasses import dataclass

from mdc_uploader.constants import DEFAULT_BASE_DIR, MDC_API_URLS
from mdc_uploader.models import ReleaseType
from mdc_uploader.typedef import MDCTarget, _OrphanedSubmission


def resolve_base_dir(base_dir: str | None) -> str:
    """Resolve the upload base directory.

    Resolution order: explicit value > DATASETS_BUNDLER_BUCKET_NAME env > /gcs default.
    """
    if base_dir:
        return base_dir
    bundler_bucket = os.environ.get("DATASETS_BUNDLER_BUCKET_NAME")
    if bundler_bucket:
        return f"gs://{bundler_bucket}"
    return DEFAULT_BASE_DIR


# Streaming defaults. Parts are 256 MB, so 24 parts in memory = 6 GB across the batch
# (pod limit 16 Gi). 10 GB: SCS 27.0 full has 20 locales >= 10 GB holding 77% of the
# bytes; every SCS delta and SPS locale is far below, so they keep one stream.
DEFAULT_PART_WORKERS = 4
DEFAULT_PART_WORKERS_MIN_GB = 10.0
DEFAULT_MAX_PARTS_IN_MEMORY = 24
_GB = 1024**3  # same unit as format_size()


@dataclass(frozen=True)
class UploaderConfig:
    """Resolved configuration for an upload run."""

    release_name: str
    upload_target: MDCTarget
    mdc_api_url: str
    mdc_api_key: str
    base_dir: str
    release_type: ReleaseType
    locales: list[str] | None  # None = auto-detect
    submission_id: str | None  # None = new submission mode
    dry_run: bool
    verbose: bool
    jobs: int = 4
    no_stream: bool = False
    # Streaming: parallel parts per locale for files >= part_workers_min_gb,
    # capped batch-wide by max_parts_in_memory.
    part_workers: int = DEFAULT_PART_WORKERS
    part_workers_min_gb: float = DEFAULT_PART_WORKERS_MIN_GB
    max_parts_in_memory: int = DEFAULT_MAX_PARTS_IN_MEMORY
    # Per-locale recovery data from --retry-failed (locale -> IDs)
    orphaned_submissions: dict[str, _OrphanedSubmission] | None = None
    # SDK state file for --resume (resumes partial multipart upload)
    resume_state_path: str | None = None
    resume_submission_id: str | None = None

    def __post_init__(self) -> None:
        """Validate config invariants."""
        if self.jobs < 1:
            raise ValueError("jobs must be >= 1")
        if self.part_workers < 1:
            raise ValueError("part_workers must be >= 1")
        if self.part_workers_min_gb < 0:
            raise ValueError("part_workers_min_gb must be >= 0")
        if self.max_parts_in_memory < 1:
            raise ValueError("max_parts_in_memory must be >= 1")
        has_path = self.resume_state_path is not None
        has_sid = self.resume_submission_id is not None
        if has_path != has_sid:
            raise ValueError(
                "resume_state_path and resume_submission_id must both be set or both None"
            )
        if has_path:
            if not self.locales or len(self.locales) != 1:
                raise ValueError("Resume mode requires exactly one locale")
            if self.dry_run:
                raise ValueError("Resume mode cannot be used with dry_run")

    def part_workers_for(self, file_size: int) -> int:
        """Parallel parts for one streamed file: large files only."""
        return self.part_workers if file_size >= self.part_workers_min_gb * _GB else 1

    @classmethod
    def from_cli(  # pylint: disable=too-many-arguments
        cls,
        *,
        release: str,
        upload_target: MDCTarget,
        base_dir: str | None,
        release_type: str,
        locales: str | None,
        submission_id: str | None,
        dry_run: bool,
        verbose: bool,
        jobs: int = 4,
        no_stream: bool = False,
        part_workers: int = DEFAULT_PART_WORKERS,
        part_workers_min_gb: float = DEFAULT_PART_WORKERS_MIN_GB,
        max_parts_in_memory: int = DEFAULT_MAX_PARTS_IN_MEMORY,
        mdc_api_key: str,
        mdc_api_url: str | None,
        orphaned_submissions: dict[str, _OrphanedSubmission] | None = None,
        resume_state_path: str | None = None,
        resume_submission_id: str | None = None,
    ) -> UploaderConfig:
        """Build config from CLI args and environment variables."""
        resolved_url = mdc_api_url or MDC_API_URLS[upload_target]
        resolved_base_dir = resolve_base_dir(base_dir)
        locale_list = [loc.strip() for loc in locales.split() if loc.strip()] if locales else None

        return cls(
            release_name=release,
            upload_target=upload_target,
            mdc_api_url=resolved_url,
            mdc_api_key=mdc_api_key,
            base_dir=resolved_base_dir,
            release_type=ReleaseType(release_type),
            locales=locale_list,
            submission_id=submission_id,
            dry_run=dry_run,
            verbose=verbose,
            jobs=jobs,
            no_stream=no_stream,
            part_workers=part_workers,
            part_workers_min_gb=part_workers_min_gb,
            max_parts_in_memory=max_parts_in_memory,
            orphaned_submissions=orphaned_submissions,
            resume_state_path=resume_state_path,
            resume_submission_id=resume_submission_id,
        )
