"""Tests for errors.py -- classification, response details, and the MDC call retry policy."""

from __future__ import annotations

from unittest.mock import MagicMock, call, patch

import pytest
from datacollective import AuthenticationError
from datacollective.errors import RateLimitError as SdkRateLimitError
from datacollective.errors import ResourceRemovedError
from google.api_core.exceptions import Forbidden as GCSForbidden
from google.api_core.exceptions import NotFound as GCSNotFound
from requests import Response
from requests.exceptions import HTTPError

from mdc_uploader.errors import (
    MDC_CALL_ATTEMPTS,
    PartUploadError,
    RateLimitError,
    TransientError,
    _extract_response_detail,
    call_mdc,
    classify_error,
    is_permanent_error,
)


class TestClassifyError:
    """Tests for classify_error categorization."""

    def test_429_detected(self) -> None:
        """429 in error message produces RateLimitError."""
        exc = Exception("HTTP 429 Too Many Requests")
        wrapped = classify_error(exc)
        assert isinstance(wrapped, RateLimitError)
        assert wrapped.retry_after == 60  # default

    def test_429_with_retry_after(self) -> None:
        """Retry-After value is extracted from error message."""
        exc = Exception("429 rate limit exceeded, Retry-After: 120")
        wrapped = classify_error(exc)
        assert isinstance(wrapped, RateLimitError)
        assert wrapped.retry_after == 120

    def test_rate_limit_text(self) -> None:
        """'rate limit' text triggers RateLimitError."""
        exc = Exception("API rate limit reached")
        wrapped = classify_error(exc)
        assert isinstance(wrapped, RateLimitError)

    def test_500_is_transient(self) -> None:
        """500 errors are wrapped as TransientError."""
        exc = Exception("Internal Server Error 500")
        wrapped = classify_error(exc)
        assert isinstance(wrapped, TransientError)

    def test_502_is_transient(self) -> None:
        """502 errors are wrapped as TransientError."""
        exc = Exception("502 Bad Gateway")
        wrapped = classify_error(exc)
        assert isinstance(wrapped, TransientError)

    @pytest.mark.parametrize(
        "exc",
        [
            # SDK 0.8 errors carry no response; the server's text can contain retry keywords.
            AuthenticationError("Authentication failed. Key revoked\nconnection timeout"),
            PermissionError("Access denied: POST /uploads -- 503 upstream"),
            # 404 / 410: the URL in the message holds ids, which can contain "503".
            FileNotFoundError("Resource not found: POST https://m/api/submissions/cm503xk0000000001"),
            ResourceRemovedError("Resource no longer available: GET https://m/api/datasets/cm502q0000000001"),
            # GCS raises its own types for a missing or refused object (bucket paths hold dates).
            GCSNotFound("GET https://storage.googleapis.com/b/cv-corpus-25.0-2026-03-09/x"),
            GCSForbidden("GET https://storage.googleapis.com/b/x: 503 upstream, access denied"),
        ],
        ids=["401", "403", "404", "410", "gcs-404", "gcs-403"],
    )
    def test_errors_a_retry_cannot_help_are_never_retried(self, exc: Exception) -> None:
        """Returned unchanged, before the keyword fallback."""
        assert is_permanent_error(exc)
        wrapped = classify_error(exc)
        assert wrapped is exc

    @pytest.mark.parametrize(
        "exc", [Exception("503 Service Unavailable"), ConnectionError("reset"), ValueError("bad")]
    )
    def test_other_errors_are_not_permanent(self, exc: Exception) -> None:
        assert not is_permanent_error(exc)

    def test_503_is_transient(self) -> None:
        """503 errors are wrapped as TransientError."""
        exc = Exception("503 Service Unavailable")
        wrapped = classify_error(exc)
        assert isinstance(wrapped, TransientError)

    def test_timeout_is_transient(self) -> None:
        """Timeout errors are wrapped as TransientError."""
        exc = Exception("Request timeout after 30s")
        wrapped = classify_error(exc)
        assert isinstance(wrapped, TransientError)

    def test_connection_is_transient(self) -> None:
        """Connection errors are wrapped as TransientError."""
        exc = Exception("Connection refused by server")
        wrapped = classify_error(exc)
        assert isinstance(wrapped, TransientError)

    def test_400_is_not_retryable(self) -> None:
        """400 errors pass through unwrapped."""
        exc = Exception("400 Bad Request: invalid locale")
        wrapped = classify_error(exc)
        assert wrapped is exc  # returned as-is

    def test_generic_error_passes_through(self) -> None:
        """Non-matching errors pass through unchanged."""
        exc = ValueError("Invalid argument")
        wrapped = classify_error(exc)
        assert wrapped is exc


@patch("mdc_uploader.errors.time.sleep")
class TestCallMdc:
    """call_mdc: a 429 is waited out on every call; a transient error is retried only when
    repeating the call is safe; anything else, or the last attempt, raises the original."""

    def test_returns_the_result(self, sleep: MagicMock) -> None:
        assert call_mdc(lambda a, b=0: a + b, 1, b=2, what="x", idempotent=False) == 3
        sleep.assert_not_called()

    @pytest.mark.parametrize("idempotent", [True, False])
    def test_rate_limit_is_waited_out_on_every_call(
        self, sleep: MagicMock, idempotent: bool
    ) -> None:
        fn = MagicMock(side_effect=[RateLimitError(42), "ok"])
        assert call_mdc(fn, what="x", idempotent=idempotent) == "ok"
        sleep.assert_called_once_with(42.0)

    def test_sdk_rate_limit_uses_its_retry_after(self, sleep: MagicMock) -> None:
        resp = _make_response(429, {"Retry-After": "90"}, "rate limited")
        fn = MagicMock(side_effect=[SdkRateLimitError(response=resp), "ok"])
        assert call_mdc(fn, what="x", idempotent=False) == "ok"
        sleep.assert_called_once_with(90.0)

    def test_rate_limit_beyond_the_cap_is_not_waited(self, sleep: MagicMock) -> None:
        err = RateLimitError(7200)
        fn = MagicMock(side_effect=err)
        with pytest.raises(RateLimitError) as raised:
            call_mdc(fn, what="x", idempotent=True, max_retry_after=3600)
        assert raised.value is err
        assert fn.call_count == 1
        sleep.assert_not_called()

    @pytest.mark.parametrize(
        "exc",
        [Exception("502 Bad Gateway"), ConnectionError("refused"), TimeoutError("timed out")],
        ids=["5xx", "connection", "timeout"],
    )
    def test_transient_error_is_retried_when_the_call_is_safe_to_repeat(
        self, sleep: MagicMock, exc: Exception
    ) -> None:
        fn = MagicMock(side_effect=[exc, exc, "ok"])
        assert call_mdc(fn, what="x", idempotent=True) == "ok"
        assert sleep.call_args_list == [call(10.0), call(30.0)]

    def test_transient_error_is_not_retried_when_the_server_may_have_acted(
        self, sleep: MagicMock
    ) -> None:
        err = ConnectionError("reset")
        fn = MagicMock(side_effect=err)
        with pytest.raises(ConnectionError) as raised:
            call_mdc(fn, what="x", idempotent=False)
        assert raised.value is err
        assert fn.call_count == 1
        sleep.assert_not_called()

    @pytest.mark.parametrize(
        "exc",
        [
            AuthenticationError("bad key"),
            PermissionError("Access denied"),
            FileNotFoundError("Resource not found: GET https://m/api/x/cm503"),
            ValueError("bad input"),
            OSError("network unreachable"),
            Exception("400 Bad Request"),
        ],
        ids=["401", "403", "404", "value", "oserror", "400"],
    )
    def test_other_errors_raise_unchanged_at_once(self, sleep: MagicMock, exc: Exception) -> None:
        fn = MagicMock(side_effect=exc)
        with pytest.raises(type(exc)) as raised:
            call_mdc(fn, what="x", idempotent=True)
        assert raised.value is exc
        assert fn.call_count == 1
        sleep.assert_not_called()

    def test_gives_up_after_max_attempts_with_the_original_error(self, sleep: MagicMock) -> None:
        err = RateLimitError(5)
        fn = MagicMock(side_effect=err)
        with pytest.raises(RateLimitError) as raised:
            call_mdc(fn, what="x", idempotent=True)
        assert raised.value is err
        assert fn.call_count == MDC_CALL_ATTEMPTS
        assert sleep.call_count == MDC_CALL_ATTEMPTS - 1


def _make_http_error(status_code: int, body: str) -> HTTPError:
    """Build a requests.HTTPError with a mock Response attached."""
    resp = Response()
    resp.status_code = status_code
    resp._content = body.encode("utf-8")  # noqa: SLF001  # pylint: disable=protected-access
    exc = HTTPError(f"{status_code} Client Error", response=resp)
    return exc


def _make_response(
    status_code: int, headers: dict[str, str] | None = None, body: str = ""
) -> Response:
    """Build a bare requests.Response with status, headers, and body."""
    resp = Response()
    resp.status_code = status_code
    resp._content = body.encode("utf-8")  # noqa: SLF001  # pylint: disable=protected-access
    if headers:
        resp.headers.update(headers)
    return resp


class TestClassifyErrorSdk057:
    """datacollective 0.5.7 raises its own RateLimitError (keyword-only `response`) on 429; verify
    classify_error maps it to the uploader's RateLimitError via status code + header."""

    def test_sdk_rate_limit_error_maps_to_retryable(self) -> None:
        """SDK RateLimitError.response(429, Retry-After) -> uploader RateLimitError, retryable."""
        from datacollective.errors import RateLimitError as SdkRateLimitError

        resp = _make_response(429, {"Retry-After": "90"}, "rate limited")
        wrapped = classify_error(SdkRateLimitError(response=resp))
        assert isinstance(wrapped, RateLimitError)
        assert wrapped.retry_after == 90

    def test_sdk_rate_limit_error_message_fallback(self) -> None:
        """Without a response, the SDK message ('Rate limit exceeded') hits the string fallback."""
        from datacollective.errors import RateLimitError as SdkRateLimitError

        wrapped = classify_error(SdkRateLimitError())
        assert isinstance(wrapped, RateLimitError)


class TestExtractResponseDetail:
    """Tests for _extract_response_detail."""

    def test_http_error_returns_status_and_body(self) -> None:
        """HTTPError with .response yields (status_code, body_text)."""
        exc = _make_http_error(400, '{"error":"locale invalid"}')
        status, body = _extract_response_detail(exc)
        assert status == 400
        assert body == '{"error":"locale invalid"}'

    def test_plain_exception_returns_none(self) -> None:
        """Plain Exception without .response yields (None, None)."""
        exc = ValueError("bad input")
        status, body = _extract_response_detail(exc)
        assert status is None
        assert body is None

    def test_none_response_returns_none(self) -> None:
        """Exception with .response = None yields (None, None)."""
        exc = Exception("fail")
        exc.response = None  # type: ignore[attr-defined]
        status, body = _extract_response_detail(exc)
        assert status is None
        assert body is None

    def test_500_response(self) -> None:
        """5xx responses are extracted correctly."""
        exc = _make_http_error(502, "Bad Gateway")
        status, body = _extract_response_detail(exc)
        assert status == 502
        assert body == "Bad Gateway"




class TestPartUploadError:
    """from_error keeps text only: the type and message of the error and of each cause."""

    def test_keeps_the_cause_chain_as_text(self) -> None:
        try:
            try:
                raise TimeoutError("read timed out")
            except TimeoutError as last:
                raise RuntimeError("Failed to upload part after 3 attempts") from last
        except RuntimeError as exc:
            err = PartUploadError.from_error(7, exc)
        assert str(err) == (
            "Part 7 upload failed: RuntimeError: Failed to upload part after 3 attempts"
            "; caused by TimeoutError: read timed out"
        )
        assert err.__cause__ is None and err.__context__ is None

    def test_an_implicit_context_counts_unless_suppressed(self) -> None:
        try:
            try:
                raise ConnectionError("reset")
            except ConnectionError:
                raise ValueError("bad response")  # noqa: B904
        except ValueError as exc:
            assert str(PartUploadError.from_error(1, exc)).endswith(
                "ValueError: bad response; caused by ConnectionError: reset"
            )
        try:
            try:
                raise ConnectionError("reset")
            except ConnectionError:
                raise ValueError("bad response") from None
        except ValueError as exc:
            assert str(PartUploadError.from_error(1, exc)).endswith("ValueError: bad response")

    def test_a_cycle_in_the_chain_ends(self) -> None:
        a, b = RuntimeError("a"), RuntimeError("b")
        a.__cause__, b.__cause__ = b, a
        assert str(PartUploadError.from_error(1, a)) == (
            "Part 1 upload failed: RuntimeError: a; caused by RuntimeError: b"
        )
