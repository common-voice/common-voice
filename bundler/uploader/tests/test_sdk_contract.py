"""Contract with the installed datacollective SDK.

We call private SDK functions (no public streaming API) and mocks elsewhere hide
signature changes: 0.5.7 added a required ``submission_id`` that broke uploads
while every test still passed.  These tests bind our exact call shapes against
the *installed* SDK, so a bump that breaks them fails here first.
"""

from __future__ import annotations

import inspect
from collections.abc import Callable
from pathlib import Path
from typing import Any

import datacollective
import datacollective.upload_utils as dc_upload_utils
import pytest
from datacollective.api_utils import _get_api_url, _send_api_request
from datacollective.models import UPDATE_FIELDS, _payload_for_fields
from datacollective.upload_utils import (
    DEFAULT_MIME_TYPE,
    UploadState,
    _complete_upload,
    _ensure_part_size_is_valid,
    _extract_etag,
    _get_presigned_part_url,
    _load_upload_state,
    _save_upload_state,
    _storage_session,
    _upload_part_with_retry,
)

from mdc_uploader.mdc import UPLOAD_MAX_WORKERS, UPLOAD_PART_SIZE, MDCClient
from mdc_uploader.models import Modality, ReleaseSpec

_STATE = object()  # placeholder argument: only the call shape is checked
_SUBMISSION = object()

# (function, args, kwargs) exactly as src/ calls them
CALLS: list[tuple[Callable[..., Any], tuple[Any, ...], dict[str, Any]]] = [
    # streaming.py
    (_get_api_url, (), {}),
    (_send_api_request, ("POST", "url"), {"json_body": {}}),
    (_ensure_part_size_is_valid, (1, 1), {}),
    (_load_upload_state, (Path("s.json"),), {}),
    (_save_upload_state, (Path("s.json"), _STATE), {}),
    (_get_presigned_part_url, ("fup", 1, "sub", False), {}),
    (_storage_session, (4,), {}),
    (_upload_part_with_retry, ("https://presigned", b""), {"session": None}),
    (_extract_etag, (_STATE,), {}),
    (_complete_upload, ("fup", "uid", [], "sha", "sub", False), {}),
    # mdc_disabler/client.py
    (_send_api_request, ("GET", "url"), {}),
    # mdc.py
    (datacollective.create_submission_draft, (_SUBMISSION,), {}),
    (datacollective.update_submission, ("sub", _SUBMISSION), {}),
    (datacollective.submit_submission, ("sub", _SUBMISSION), {}),
    (
        datacollective.upload_dataset_file,
        (),
        {
            "file_path": "f.tar.gz",
            "submission_id": "sub",
            "state_path": "s.json",
            "part_size": UPLOAD_PART_SIZE,
            "max_workers": UPLOAD_MAX_WORKERS,
            "enable_logging": False,
            "show_progress": False,
        },
    ),
]


@pytest.mark.parametrize(
    ("fn", "args", "kwargs"),
    CALLS,
    ids=[f"{fn.__module__}.{fn.__name__}" for fn, _, _ in CALLS],
)
def test_call_shape_binds(
    fn: Callable[..., Any], args: tuple[Any, ...], kwargs: dict[str, Any]
) -> None:
    inspect.signature(fn).bind(*args, **kwargs)


def test_module_attributes_we_rely_on() -> None:
    # mdc.py patches DEFAULT_PART_SIZE; streaming.py reads it and DEFAULT_MIME_TYPE.
    assert isinstance(dc_upload_utils.DEFAULT_PART_SIZE, int)
    assert DEFAULT_MIME_TYPE == "application/gzip"
    # The authenticated dataset GET relies on the key being sent by default.
    assert inspect.signature(_send_api_request).parameters["include_auth_headers"].default is True


def test_upload_state_round_trip(tmp_path: Path) -> None:
    """The UploadState our streaming path builds is accepted and survives save/load."""
    state = UploadState(
        submissionId="sub",
        fileUploadId="fup",
        uploadId="uid",
        fileSize=10,
        partSize=5,
        filename="en.tar.gz",
        mimeType=DEFAULT_MIME_TYPE,
        parts=[],
        checksum=None,
    )
    path = tmp_path / "state.json"
    _save_upload_state(path, state)
    loaded = _load_upload_state(path)
    assert loaded is not None
    assert loaded.isSample is False
    assert loaded.uploadId == "uid"


@pytest.mark.parametrize("modality", [Modality.SCS, Modality.SPS])
@pytest.mark.parametrize("datasheet", ["# Datasheet\n\ntext\n", ""])
def test_build_submission_fields_all_reach_update_payload(
    modality: Modality, datasheet: str
) -> None:
    """Every field we set is valid for the model and sent on update (none silently dropped)."""
    spec = ReleaseSpec(
        release_name="cv-corpus-99.0-2026-12-04",
        modality=modality,
        version="99.0",
        date="2026-12-04",
    )
    sub = MDCClient(api_key="k", api_url="http://t").build_submission(
        release_spec=spec,
        english_name="Turkish",
        native_name="Türkçe",
        locale="tr",
        license_name="CC-BY 4.0",
        datasheet_text=datasheet,
    )
    ours = set(sub.model_dump(exclude_none=True)) - {"agreeToSubmit"}  # sent on submit
    payload = _payload_for_fields(sub, UPDATE_FIELDS)
    assert ours <= set(payload), f"dropped by the SDK: {ours - set(payload)}"
    assert all(v != "" for v in payload.values())
