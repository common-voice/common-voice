"""MDC SDK wrapper: the four submission steps, each MDC call under errors.call_mdc."""

from __future__ import annotations

import os
import threading
from typing import Any

from datacollective import (
    DatasetSubmission,
    License,
    Task,
    Visibility,
    create_submission_draft,
    submit_submission,
    update_submission,
    upload_dataset_file,
)

from mdc_uploader.constants import (
    ADDITIONAL_CONDITIONS,
    DESCRIPTIONS,
    FORBIDDEN_USAGE,
    INTENDED_USAGE,
    POINT_OF_CONTACT_EMAIL,
    POINT_OF_CONTACT_NAME,
    RESTRICTIONS,
    UPLOAD_PART_SIZE,
)
from mdc_uploader.errors import _extract_response_detail, call_mdc
from mdc_uploader.log import logger
from mdc_uploader.models import ReleaseSpec
from mdc_uploader.streaming import stream_upload_from_gcs

# Parts uploaded concurrently by upload_dataset_file (the SDK's own default since 0.8). It holds
# at most (workers + 1) parts in memory: ~1.25 GB at 256 MB parts, well inside the pod's 16 Gi
# limit. Only the file paths use it (--no-stream, resume, new version); GCS streaming
# sizes its own workers per locale (--part-workers, see config.part_workers_for).
UPLOAD_MAX_WORKERS = 4

# -- License mapping ----------------------------------------------------------

LICENSE_MAP: dict[str, License] = {
    "CC0_1_0": License.CC0_1_0,
    "CC-BY 4.0": License.CC_BY_4_0,
    "CC_BY_4_0": License.CC_BY_4_0,
}


# -- MDC client ----------------------------------------------------------------


class MDCClient:
    """Wraps datacollective SDK functions with retry logic."""

    def __init__(self, api_key: str, api_url: str, verbose: bool = False) -> None:
        # The datacollective SDK reads these env vars
        os.environ["MDC_API_KEY"] = api_key
        os.environ["MDC_API_URL"] = api_url
        self.api_url = api_url
        self.verbose = verbose

    def build_submission(
        self,
        release_spec: ReleaseSpec,
        english_name: str,
        native_name: str,
        locale: str,
        license_name: str | None,
        datasheet_text: str,
    ) -> DatasetSubmission:
        """Build a DatasetSubmission with all metadata fields."""
        modality_key = release_spec.modality.value
        modality_display = release_spec.modality_display
        version = release_spec.version

        descs = DESCRIPTIONS[modality_key]
        short_desc = descs["short"].format(english=english_name)
        long_desc = descs["long"].format(english=english_name, native=native_name)

        # Resolve license enum
        license_enum = License.CC0_1_0
        if license_name and license_name in LICENSE_MAP:
            license_enum = LICENSE_MAP[license_name]

        name = f"Common Voice {modality_display} {version} - {english_name}"

        return DatasetSubmission(
            name=name,
            shortDescription=short_desc,
            longDescription=long_desc,
            task=Task.ASR,
            licenseAbbreviation=license_enum,
            locale=locale,
            format="MP3",
            forbiddenUsage=FORBIDDEN_USAGE,
            additionalConditions=ADDITIONAL_CONDITIONS,
            intendedUsage=INTENDED_USAGE,
            restrictions=RESTRICTIONS,
            other=datasheet_text or "No datasheet available for this release.",
            pointOfContactFullName=POINT_OF_CONTACT_NAME,
            pointOfContactEmail=POINT_OF_CONTACT_EMAIL,
            # Required for final submission since datacollective 0.5.2.
            showContactInfo=True,
            visibility=Visibility.PUBLIC,
            agreeToSubmit=True,
        )

    def create_and_upload(
        self,
        file_path: str,
        submission: DatasetSubmission,
        state_path: str | None = None,
    ) -> tuple[str, bool]:
        """Step-by-step submission using the SDK's documented public API.

        Steps: (1) create draft, (2) upload file, (3) update metadata,
        (4) submit for review.  Each step has per-step error handling so
        we capture the submission_id and file_upload_id for recovery.

        Args:
            state_path: Where the SDK should write multipart upload state.
                        When on a GCS-backed mount this survives pod eviction.

        Returns (submission_id, success).
        """
        # Step 1: Create draft
        logger.info("MDC", "Step 1/4: Creating draft submission...")
        try:
            draft = call_mdc(
                create_submission_draft, submission, what="Draft creation", idempotent=False
            )
        except Exception as exc:
            _log_step_error("Step 1/4: Draft creation failed", exc, submission)
            raise
        submission_id: str = draft.get("submission", {}).get("id", "")
        if not submission_id:
            raise RuntimeError("Draft creation did not return a submission ID")
        logger.info("MDC", "Step 1/4: Draft created (submission_id=%s)", submission_id)

        # Step 2: Upload file
        logger.info("MDC", "Step 2/4: Uploading %s...", os.path.basename(file_path))
        try:
            upload_kwargs: dict[str, Any] = {
                "file_path": file_path,
                "submission_id": submission_id,
                "part_size": UPLOAD_PART_SIZE,
                "max_workers": UPLOAD_MAX_WORKERS,
                "enable_logging": self.verbose,
                "show_progress": self.verbose,
            }
            if state_path is not None:
                upload_kwargs["state_path"] = state_path
            upload_state = call_mdc(
                upload_dataset_file, what="Upload", idempotent=True, **upload_kwargs
            )
        except Exception as exc:
            _log_step_error("Step 2/4: Upload failed", exc, submission)
            raise OrphanedDraftError(
                submission_id=submission_id,
                message=f"Upload failed: {exc}",
            ) from exc
        file_upload_id: str = upload_state.fileUploadId
        logger.info(
            "MDC",
            "Step 2/4: Upload complete (file_upload_id=%s)",
            file_upload_id,
        )

        # Steps 3+4: Update metadata and submit
        return self._finalize_submission(
            submission_id,
            file_upload_id,
            submission,
        )

    def stream_and_upload(
        self,
        bucket_name: str,
        blob_path: str,
        submission: DatasetSubmission,
        state_path: str,
        locale: str = "",
        max_workers: int = 1,
        part_slots: threading.Semaphore | None = None,
    ) -> tuple[str, bool]:
        """Stream upload from GCS: draft -> stream -> metadata -> submit.

        Uses GCS range reads instead of downloading to a temp file.
        Steps: (1) create draft, (2) stream upload, (3) update metadata,
        (4) submit for review.

        Returns (submission_id, success).
        """
        # Step 1: Create draft
        logger.info("MDC", "Step 1/4: Creating draft submission...")
        try:
            draft = call_mdc(
                create_submission_draft, submission, what="Draft creation", idempotent=False
            )
        except Exception as exc:
            _log_step_error("Step 1/4: Draft creation failed", exc, submission)
            raise
        submission_id: str = draft.get("submission", {}).get("id", "")
        if not submission_id:
            raise RuntimeError("Draft creation did not return a submission ID")
        logger.info("MDC", "Step 1/4: Draft created (submission_id=%s)", submission_id)

        # Step 2: Stream upload from GCS
        logger.info(
            "MDC",
            "Step 2/4: Streaming gs://%s/%s...",
            bucket_name,
            blob_path,
        )
        try:
            upload_state = stream_upload_from_gcs(
                bucket_name=bucket_name,
                blob_path=blob_path,
                submission_id=submission_id,
                state_path=state_path,
                locale=locale,
                max_workers=max_workers,
                part_slots=part_slots,
            )
        except Exception as exc:
            _log_step_error("Step 2/4: Stream upload failed", exc, submission)
            raise OrphanedDraftError(
                submission_id=submission_id,
                message=f"Stream upload failed: {exc}",
            ) from exc
        file_upload_id: str = upload_state.fileUploadId
        logger.info(
            "MDC",
            "Step 2/4: Stream upload complete (file_upload_id=%s)",
            file_upload_id,
        )

        # Steps 3+4: Update metadata and submit
        return self._finalize_submission(
            submission_id,
            file_upload_id,
            submission,
        )

    def resume_and_upload(
        self,
        file_path: str,
        submission: DatasetSubmission,
        resume_state_path: str,
        submission_id: str,
    ) -> tuple[str, bool]:
        """Resume a partially uploaded file and finalize the submission.

        Skips step 1 (draft already exists). Step 2 resumes from SDK state
        file -- only missing parts are uploaded. Steps 3-4 proceed as normal.
        """
        logger.info(
            "MDC",
            "Step 1/4: Skipped -- reusing existing draft %s",
            submission_id,
        )
        logger.info(
            "MDC",
            "Step 2/4: Resuming upload of %s (state: %s)...",
            os.path.basename(file_path),
            resume_state_path,
        )
        try:
            upload_state = call_mdc(
                upload_dataset_file,
                what="Resume upload",
                idempotent=True,
                file_path=file_path,
                submission_id=submission_id,
                state_path=resume_state_path,
                part_size=UPLOAD_PART_SIZE,  # ignored by SDK when resuming (keeps state.partSize)
                max_workers=UPLOAD_MAX_WORKERS,
                enable_logging=self.verbose,
                show_progress=self.verbose,
            )
        except Exception as exc:
            _log_step_error("Step 2/4: Resume upload failed", exc, submission)
            raise OrphanedDraftError(
                submission_id=submission_id,
                message=f"Resume upload failed: {exc}",
            ) from exc
        file_upload_id: str = upload_state.fileUploadId
        logger.info(
            "MDC",
            "Step 2/4: Upload complete (file_upload_id=%s)",
            file_upload_id,
        )

        # Steps 3+4: Update metadata and submit
        return self._finalize_submission(
            submission_id,
            file_upload_id,
            submission,
        )

    def recover_submission(
        self,
        submission_id: str,
        file_upload_id: str,
        submission: DatasetSubmission,
    ) -> tuple[str, bool]:
        """Resume a failed submission from step 3 (metadata update).

        Used by --retry-failed when the upload succeeded but metadata
        update or submit failed.  Skips draft creation and file upload.
        """
        logger.info(
            "MDC",
            "Recovering orphaned draft %s (skipping steps 1-2, file_upload_id=%s)",
            submission_id,
            file_upload_id,
        )
        return self._finalize_submission(
            submission_id,
            file_upload_id,
            submission,
        )

    def _finalize_submission(
        self,
        submission_id: str,
        file_upload_id: str,
        submission: DatasetSubmission,
    ) -> tuple[str, bool]:
        """Steps 3+4: update metadata and submit for review."""
        submission.fileUploadId = file_upload_id

        # Step 3: Update metadata
        logger.info("MDC", "Step 3/4: Updating metadata for %s...", submission_id)
        try:
            call_mdc(
                update_submission, submission_id, submission,
                what="Metadata update", idempotent=True,
            )
        except Exception as exc:
            _log_step_error("Step 3/4: Metadata update failed", exc, submission)
            raise OrphanedDraftError(
                submission_id=submission_id,
                message=f"Metadata update failed: {exc}",
                file_upload_id=file_upload_id,
                response_body=_extract_response_detail(exc)[1],
            ) from exc
        logger.info("MDC", "Step 3/4: Metadata updated")

        # Step 4: Submit for review
        logger.info("MDC", "Step 4/4: Submitting %s for review...", submission_id)
        try:
            response: dict[str, Any] = call_mdc(
                submit_submission, submission_id, submission,
                what="Submit", idempotent=False,
            )
        except Exception as exc:
            _log_step_error("Step 4/4: Submit failed", exc, submission)
            raise OrphanedDraftError(
                submission_id=submission_id,
                message=f"Submit failed: {exc}",
                file_upload_id=file_upload_id,
                response_body=_extract_response_detail(exc)[1],
            ) from exc

        status = response.get("submission", {}).get("status", "unknown")
        logger.info("MDC", "Step 4/4: Submitted -- status: %s", status)
        return submission_id, True

    def upload_new_version(self, file_path: str, submission_id: str) -> bool:
        """Upload a new file version to an existing dataset."""
        try:
            call_mdc(
                upload_dataset_file,
                what="New version upload",
                idempotent=True,
                file_path=file_path,
                submission_id=submission_id,
                part_size=UPLOAD_PART_SIZE,
                max_workers=UPLOAD_MAX_WORKERS,
                enable_logging=self.verbose,
                show_progress=self.verbose,
            )
        except Exception as exc:
            _log_error("New version upload failed", exc)
            raise
        logger.info("MDC", "New version uploaded to %s", submission_id)
        return True


class OrphanedDraftError(Exception):
    """Raised when a draft was created but the upload/submit failed."""

    def __init__(
        self,
        submission_id: str,
        message: str,
        file_upload_id: str | None = None,
        response_body: str | None = None,
    ) -> None:
        self.submission_id = submission_id
        self.file_upload_id = file_upload_id
        self.response_body = response_body
        super().__init__(f"Orphaned draft {submission_id}: {message}")


_MAX_LOG_BODY = 2000  # cap logged response/payload bodies


def _log_step_error(
    step: str,
    exc: Exception,
    submission: DatasetSubmission,
) -> None:
    """Log detailed error info for a failed submission step."""
    payload = submission.model_dump(exclude_none=True)
    # "other" is the full datasheet text -- replace with length summary
    if "other" in payload:
        payload["other"] = f"<datasheet {len(payload['other'])} chars>"
    logger.error("MDC", "%s -- Request payload: %s", step, payload)
    _log_error(step, exc)


def _log_error(step: str, exc: Exception) -> None:
    """Log a failed step's error, with the server's response body when there is one."""
    status_code, response_body = _extract_response_detail(exc)
    if response_body:
        body = response_body[:_MAX_LOG_BODY]
        if len(response_body) > _MAX_LOG_BODY:
            body += f"... ({len(response_body)} chars total)"
        logger.error("MDC", "%s -- HTTP %s | Response body: %s", step, status_code, body)
    logger.error("MDC", "%s -- [%s]: %s", step, type(exc).__name__, exc)
