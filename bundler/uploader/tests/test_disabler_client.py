"""Tests for mdc_disabler.client (resolve, set_private, 429 backoff)."""

from __future__ import annotations

from unittest.mock import MagicMock, patch

import pytest
from datacollective import AuthenticationError

from mdc_disabler.client import DisableClient, _get_owned_dataset_details
from mdc_uploader.errors import RateLimitError


def _client() -> DisableClient:
    return DisableClient(api_key="k", api_url="http://t", max_retry_after=600, max_attempts=3)


class TestResolve:
    @patch("mdc_disabler.client._get_owned_dataset_details")
    def test_returns_submission_id(self, mock_get: MagicMock) -> None:
        mock_get.return_value = {"submissionId": "s-1"}
        assert _client().resolve_submission_id("d-1") == "s-1"

    @patch("mdc_disabler.client._get_owned_dataset_details")
    def test_missing_submission_id_returns_empty(self, mock_get: MagicMock) -> None:
        mock_get.return_value = {"id": "d-1"}
        assert _client().resolve_submission_id("d-1") == ""

    @patch("mdc_disabler.client._get_owned_dataset_details")
    def test_exception_returns_empty(self, mock_get: MagicMock) -> None:
        mock_get.side_effect = RuntimeError("boom")
        assert _client().resolve_submission_id("d-1") == ""


class TestOwnedDatasetDetails:
    """The GET must carry the API key: submissionId is only returned to the owner."""

    @patch("mdc_disabler.client._get_api_url", autospec=True, return_value="http://t/api")
    @patch("mdc_disabler.client._send_api_request", autospec=True)
    def test_sends_authenticated_get(self, mock_send: MagicMock, _url: MagicMock) -> None:
        body = {"id": "cmabc0123456789xyz", "submissionId": "s-1"}
        mock_send.return_value.json.return_value = body
        assert _get_owned_dataset_details("cmabc0123456789xyz") == body
        mock_send.assert_called_once_with("GET", "http://t/api/datasets/cmabc0123456789xyz")

    def test_auth_header_is_added_by_sdk_default(self) -> None:
        # Guard: _send_api_request must still default to sending the API key.
        import inspect

        from datacollective.api_utils import _send_api_request

        param = inspect.signature(_send_api_request).parameters["include_auth_headers"]
        assert param.default is True

    @pytest.mark.parametrize(
        "bad_id",
        ["", "  ", "cmabc0123456789xyz\n", " cmabc0123456789xyz", "short1",
         "cmabc0123456789xyz/visibility", "../cmabc0123456789xyz", "cmabc0123456789xyz?x=1"],
    )
    @patch("mdc_disabler.client._send_api_request", autospec=True)
    def test_malformed_id_never_reaches_the_request(self, mock_send: MagicMock, bad_id) -> None:
        """The request carries the API key: only an id of the shape org_page parses goes out."""
        with pytest.raises(ValueError, match="not an MDC dataset id"):
            _get_owned_dataset_details(bad_id)
        mock_send.assert_not_called()


class TestSetPrivate:
    @patch("mdc_disabler.client.update_submission", autospec=True)
    def test_success(self, mock_update: MagicMock) -> None:
        assert _client().set_private("s-1") is True
        mock_update.assert_called_once()

    @patch("mdc_disabler.client.update_submission", autospec=True)
    def test_failure_returns_false(self, mock_update: MagicMock) -> None:
        mock_update.side_effect = RuntimeError("nope")
        assert _client().set_private("s-1") is False


class TestRetry:
    @patch("mdc_uploader.errors.time.sleep")
    @patch("mdc_disabler.client.update_submission", autospec=True)
    def test_auth_error_not_retried(self, mock_update: MagicMock, mock_sleep: MagicMock) -> None:
        # Message contains "timeout": keyword matching alone would retry a revoked key.
        mock_update.side_effect = AuthenticationError("Authentication failed (timeout)")
        assert _client().set_private("s-1") is False
        assert mock_update.call_count == 1
        mock_sleep.assert_not_called()

    @patch("mdc_uploader.errors.time.sleep")
    @patch("mdc_disabler.client.update_submission", autospec=True)
    def test_missing_submission_not_retried(
        self, mock_update: MagicMock, mock_sleep: MagicMock
    ) -> None:
        # SDK 404: no response, and the URL's id contains "503" -- the type decides.
        mock_update.side_effect = FileNotFoundError(
            "Resource not found: PATCH https://m/api/submissions/cm503xk0000000001"
        )
        assert _client().set_private("cm503xk0000000001") is False
        assert mock_update.call_count == 1
        mock_sleep.assert_not_called()

    @patch("mdc_uploader.errors.time.sleep")
    @patch("mdc_disabler.client.update_submission", autospec=True)
    def test_waits_then_succeeds_on_429(
        self, mock_update: MagicMock, mock_sleep: MagicMock
    ) -> None:
        mock_update.side_effect = [RateLimitError(5, "429"), MagicMock()]
        assert _client().set_private("s-1") is True
        mock_sleep.assert_called_once_with(5)
        assert mock_update.call_count == 2

    @patch("mdc_uploader.errors.time.sleep")
    @patch("mdc_disabler.client.update_submission", autospec=True)
    def test_gives_up_after_max_attempts(
        self, mock_update: MagicMock, mock_sleep: MagicMock
    ) -> None:
        mock_update.side_effect = RateLimitError(5, "429")
        assert _client().set_private("s-1") is False
        # max_attempts=3 -> 2 sleeps between 3 tries
        assert mock_sleep.call_count == 2

    @patch("mdc_uploader.errors.time.sleep")
    @patch("mdc_disabler.client.update_submission", autospec=True)
    def test_gives_up_when_retry_after_exceeds_cap(
        self, mock_update: MagicMock, mock_sleep: MagicMock
    ) -> None:
        # retry_after 700 > max_retry_after 600 -> not honored -> no sleep, give up
        mock_update.side_effect = RateLimitError(700, "429")
        assert _client().set_private("s-1") is False
        mock_sleep.assert_not_called()
