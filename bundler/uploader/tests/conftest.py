"""Shared test fixtures."""

from __future__ import annotations

from typing import Any

import pytest


@pytest.fixture(autouse=True)
def no_real_google_cloud(monkeypatch: pytest.MonkeyPatch) -> None:
    """No test may reach Google Cloud with the developer's own credentials: a GCS client
    that was not patched looks them up through google.auth.default, which fails here."""

    def refuse(*_args: Any, **_kwargs: Any) -> Any:
        raise RuntimeError("a test tried to reach Google Cloud: patch its GCS client")

    monkeypatch.setattr("google.auth.default", refuse)
