"""Type stubs for datacollective.api_utils (v0.8.1)."""

from typing import Any

import requests

DEFAULT_API_URL: str
ENV_API_KEY: str
ENV_API_URL: str
HTTP_TIMEOUT: tuple[int, int]

def _send_api_request(
    method: str,
    url: str,
    stream: bool = ...,
    extra_headers: dict[str, str] | None = ...,
    timeout: tuple[int, int] | None = ...,
    include_auth_headers: bool = ...,
    json_body: dict[str, Any] | None = ...,
    params: dict[str, Any] | None = ...,
    source_function: str | None = ...,
) -> requests.Response: ...
def _get_api_url() -> str: ...
def _format_bytes(bytes_val: int) -> str: ...
