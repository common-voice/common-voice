"""MDC error types, their classification, and the one retry policy for MDC API calls.

Shared by mdc.py, streaming.py, pipeline.py and mdc_disabler: every MDC call goes
through call_mdc, and every retry layer asks is_permanent_error.
"""

from __future__ import annotations

import re
import time
from collections.abc import Callable
from typing import Any

from datacollective import AuthenticationError
from google.api_core.exceptions import Forbidden as GCSForbidden
from google.api_core.exceptions import NotFound as GCSNotFound

from mdc_uploader.constants import MAX_RETRY_AFTER_SECONDS
from mdc_uploader.log import logger

# Tries per MDC call, the first included.
MDC_CALL_ATTEMPTS = 3


class RateLimitError(Exception):
    """Raised when MDC returns 429 with a Retry-After header."""

    def __init__(self, retry_after: int, message: str = "") -> None:
        self.retry_after = retry_after
        super().__init__(message or f"429 Too Many Requests (Retry-After: {retry_after}s)")


class TransientError(Exception):
    """Wraps transient errors (5xx, connection) for retry."""


class PartUploadError(RuntimeError):
    """A part's PUT failed.

    Keeps the error's text, its causes' text, and the storage response's status
    and body as plain values, never the error itself: that holds the part's
    buffer (in its request, its frames, and reference cycles among them).
    """

    def __init__(
        self,
        part_number: int,
        message: str,
        status_code: int | None = None,
        response_body: str | None = None,
    ) -> None:
        super().__init__(f"Part {part_number} upload failed: {message}")
        self.part_number = part_number
        self.status_code = status_code
        self.response_body = response_body

    @classmethod
    def from_error(cls, part_number: int, exc: Exception) -> PartUploadError:
        response = getattr(exc, "response", None)
        status = getattr(response, "status_code", None)
        body = getattr(response, "text", None)
        return cls(
            part_number,
            _describe(exc),
            status if isinstance(status, int) else None,
            body if isinstance(body, str) and body else None,
        )


def _describe(exc: BaseException) -> str:
    """The error's type and text, then each cause's: the SDK raises a part's last
    connection error as the cause of its "Failed to upload part" error."""
    texts: list[str] = []
    seen: set[int] = set()
    current: BaseException | None = exc
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        texts.append(f"{type(current).__name__}: {current}")
        current = current.__cause__ or (
            None if current.__suppress_context__ else current.__context__
        )
    return "; caused by ".join(texts)


def is_permanent_error(exc: BaseException) -> bool:
    """True when retrying cannot help.

    The SDK raises its error statuses with no response object: 401 as AuthenticationError
    (bad or revoked key), 403 as the builtin PermissionError (access denied), 404 as the
    builtin FileNotFoundError and 410 as its subclass ResourceRemovedError (dataset or
    submission gone) -- the URL in their message can hold ids like ``cm503...``, so they
    are told apart by type, before classify_error's text fallback. The builtins also
    cover local file errors (EACCES, ENOENT): a tarball that is not there. GCS raises
    its own types for the same two cases, a missing or refused object. Every retry
    layer asks this: call_mdc (per call) and the batch loop.
    """
    return isinstance(
        exc,
        (AuthenticationError, PermissionError, FileNotFoundError, GCSNotFound, GCSForbidden),
    )


def _extract_response_detail(exc: Exception) -> tuple[int | None, str | None]:
    """Extract HTTP status code and response body from a requests.HTTPError.

    The datacollective SDK's send_api_request() calls raise_for_status() which
    raises requests.HTTPError with the full Response attached as exc.response.
    This lets us capture the server's error detail without coupling to SDK internals.
    """
    if isinstance(exc, PartUploadError):  # kept as plain values: the response holds the part
        return exc.status_code, exc.response_body
    resp = getattr(exc, "response", None)
    if resp is None:
        return None, None
    try:
        return resp.status_code, resp.text
    except (AttributeError, TypeError):  # noqa: BLE001
        return None, None


def _extract_retry_after(exc: Exception, default: int = 60) -> int:
    """Extract Retry-After seconds from response headers or exception text."""
    resp = getattr(exc, "response", None)
    if resp is not None:
        try:
            header = resp.headers.get("Retry-After", "")
            if str(header).isdigit():
                return int(header)
        except (AttributeError, TypeError):
            pass
    match = re.search(r"retry.after[:\s]+(\d+)", str(exc), re.IGNORECASE)
    if match:
        return int(match.group(1))
    return default


def classify_error(exc: Exception) -> Exception:
    """Map an SDK error to RateLimitError / TransientError (retried), else return it."""
    if isinstance(exc, (RateLimitError, TransientError)) or is_permanent_error(exc):
        return exc

    # Status code is authoritative; string matching is fallback for no-response errors.
    status_code, _ = _extract_response_detail(exc)
    if status_code == 429:
        return RateLimitError(_extract_retry_after(exc), str(exc))
    if status_code is not None and 500 <= status_code < 600:
        return TransientError(str(exc))

    # String fallback for bare network errors (no response object).
    exc_str = str(exc).lower()
    if "too many requests" in exc_str or "rate limit" in exc_str:
        return RateLimitError(_extract_retry_after(exc), str(exc))
    if any(kw in exc_str for kw in ("500", "502", "503", "504", "timeout", "connection")):
        return TransientError(str(exc))
    # Type check for bare network errors (NOT OSError — requests.HTTPError inherits it).
    if isinstance(exc, (ConnectionError, TimeoutError)):
        return TransientError(str(exc))
    # Not retried (includes every is_permanent_error)
    return exc


def call_mdc[T](  # pylint: disable=too-many-arguments
    fn: Callable[..., T],
    *args: Any,
    what: str,
    idempotent: bool,
    max_attempts: int = MDC_CALL_ATTEMPTS,
    max_retry_after: int = MAX_RETRY_AFTER_SECONDS,
    **kwargs: Any,
) -> T:
    """Call one MDC API function under the one retry policy, and return its result.

    A 429 means the server did nothing, so it is waited out (Retry-After, up to
    *max_retry_after*) on every call. A transient error (5xx, dropped connection)
    may come after the server acted, so it is retried only when repeating the call
    is safe: *idempotent* (a GET, a PATCH, or an upload that resumes from its state
    file). Anything else, or the last attempt, raises the original error.
    """
    attempt = 0
    while True:
        attempt += 1
        try:
            return fn(*args, **kwargs)
        except Exception as exc:
            wrapped = classify_error(exc)
            if attempt >= max_attempts:
                raise
            if isinstance(wrapped, RateLimitError):
                if wrapped.retry_after > max_retry_after:
                    raise
                wait = float(wrapped.retry_after)
                logger.warning(
                    "MDC", "%s rate-limited -- waiting %ds (attempt %d/%d)",
                    what, wrapped.retry_after, attempt, max_attempts,
                )
            elif isinstance(wrapped, TransientError) and idempotent:
                wait = min(10.0 * (3 ** (attempt - 1)), 90.0)
                logger.warning(
                    "MDC", "%s transient error -- retrying in %.0fs (attempt %d/%d): %s",
                    what, wait, attempt, max_attempts, exc,
                )
            else:
                raise
        time.sleep(wait)
