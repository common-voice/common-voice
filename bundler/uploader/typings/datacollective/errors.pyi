"""Type stubs for datacollective.errors (v0.8.1)."""

import requests

class AuthenticationError(RuntimeError): ...
class ResourceRemovedError(FileNotFoundError): ...

class RateLimitError(RuntimeError):
    response: requests.Response | None
    def __init__(
        self,
        *,
        response: requests.Response | None = ...,
        hint: str | None = ...,
    ) -> None: ...
