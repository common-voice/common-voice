"""MDC client for mdc-disable: resolve dataset id -> submission id, set visibility=private."""

from __future__ import annotations

import os
import re
from typing import Any

from datacollective import (
    DatasetSubmission,
    Visibility,
    update_submission,
)
from datacollective.api_utils import _get_api_url, _send_api_request

from mdc_disabler.constants import DATASET_ID_PATTERN
from mdc_uploader.constants import MAX_RETRY_AFTER_SECONDS
from mdc_uploader.errors import _extract_response_detail, call_mdc
from mdc_uploader.log import logger

_DATASET_ID_RE = re.compile(DATASET_ID_PATTERN, re.IGNORECASE)  # as org_page matches it


def _get_owned_dataset_details(dataset_id: str) -> dict[str, Any]:
    """GET /datasets/{id} *with* the API key and return the JSON body.

    The API includes ``submissionId`` only for the caller's own datasets.  The
    SDK's ``get_dataset_details()`` sends this request anonymously since 0.8.1
    (0.5.2 sent the key), so it can no longer resolve the submission id.
    """
    # The id goes into the path of a request that carries the API key: only a
    # well-formed id, the same shape org_page parses, ever reaches the URL.
    if not _DATASET_ID_RE.fullmatch(dataset_id):
        raise ValueError(f"not an MDC dataset id: {dataset_id!r}")
    resp = _send_api_request("GET", f"{_get_api_url()}/datasets/{dataset_id}")
    return dict(resp.json())


class DisableClient:
    """Resolve dataset ids and PATCH submissions to visibility=private, each call under call_mdc."""

    def __init__(
        self,
        api_key: str,
        api_url: str,
        max_attempts: int = 5,
        max_retry_after: int = MAX_RETRY_AFTER_SECONDS,
    ) -> None:
        # The datacollective SDK reads these env vars.
        os.environ["MDC_API_KEY"] = api_key
        os.environ["MDC_API_URL"] = api_url
        self.max_attempts = max_attempts
        self.max_retry_after = max_retry_after

    def resolve_submission_id(self, dataset_id: str) -> str:
        """dataset id -> submissionId via an authenticated dataset GET. "" on failure (logged)."""
        try:
            details = call_mdc(
                _get_owned_dataset_details, dataset_id,
                what="resolve", idempotent=True,
                max_attempts=self.max_attempts, max_retry_after=self.max_retry_after,
            )
        except Exception as exc:  # pylint: disable=broad-exception-caught
            status_code, _ = _extract_response_detail(exc)
            detail = f" (HTTP {status_code})" if status_code is not None else ""
            logger.error("MDC", "Failed to resolve dataset %s%s: %s", dataset_id, detail, exc)
            return ""
        submission_id = str(details.get("submissionId", ""))
        if not submission_id:
            logger.error("MDC", "Dataset %s has no submissionId", dataset_id)
        return submission_id

    def set_private(self, submission_id: str) -> bool:
        """PATCH visibility=private on a submission. False on failure (logged)."""
        try:
            call_mdc(
                update_submission,
                submission_id,
                DatasetSubmission(visibility=Visibility.PRIVATE),
                what="disable",
                idempotent=True,
                max_attempts=self.max_attempts,
                max_retry_after=self.max_retry_after,
            )
        except Exception as exc:  # pylint: disable=broad-exception-caught
            status_code, _ = _extract_response_detail(exc)
            detail = f" (HTTP {status_code})" if status_code is not None else ""
            logger.error("MDC", "Failed to disable %s%s: %s", submission_id, detail, exc)
            return False
        return True
