"""Tests for pipeline.py with mocked MDC client."""

import os
import shutil
import threading
from contextlib import ExitStack
from unittest.mock import MagicMock, patch

import pytest
from datacollective import AuthenticationError
from datacollective.errors import ResourceRemovedError
from google.api_core.exceptions import Forbidden as GCSForbidden
from google.api_core.exceptions import NotFound as GCSNotFound

from mdc_uploader.config import UploaderConfig
from mdc_uploader.mdc import OrphanedDraftError
from mdc_uploader.models import LocaleUploadJob, ReleaseType
from mdc_uploader.naming import parse_release_name
from mdc_uploader.pipeline import (
    _Download,
    _local_tarball,
    _preserve_sdk_state_local,
    _sdk_state_path,
    _try_fadvise,
    build_jobs,
    process_locale,
    run_batch,
)


def _fetches(path, *, downloaded: bool = False):
    """Stand-in for _local_tarball; a downloaded file goes to the caller, as there."""

    def fetch(job, base_dir, download):
        if downloaded:
            download.path = str(path)
        return str(path)

    return fetch


# Stand-in for _locate_tarball where a test fetches through _fetches: the tarball is there.
_TARBALL_IS_THERE = patch("mdc_uploader.pipeline._locate_tarball", new=MagicMock(return_value=""))


def _lang_entry(code: str, english: str, native: str) -> dict[str, object]:
    """Build a minimal LanguageData dict for mocking."""
    return {
        "id": 1,
        "code": code,
        "english_name": english,
        "native_name": native,
        "text_direction": "LTR",
        "variants": [],
        "predefined_accents": [],
    }


@pytest.fixture
def release_dir(tmp_path):
    """Create a test release directory with tarballs and datasheets."""
    release = "sps-corpus-3.0-2026-03-09"
    rel_dir = tmp_path / release
    rel_dir.mkdir()

    ds_dir = rel_dir / "datasheets"
    ds_dir.mkdir()

    # Create test tarballs
    (rel_dir / f"{release}-ga-IE.tar.gz").write_bytes(b"x" * 100)
    (rel_dir / f"{release}-en.tar.gz").write_bytes(b"x" * 500)
    (rel_dir / f"{release}-mt.tar.gz").write_bytes(b"x" * 50)

    # Create a datasheet
    (ds_dir / f"{release}-datasheet-ga-IE.md").write_text("# Datasheet for ga-IE", encoding="utf-8")

    return tmp_path


@pytest.fixture
def config(release_dir):
    """Create a test UploaderConfig."""
    return UploaderConfig(
        release_name="sps-corpus-3.0-2026-03-09",
        upload_target="dev",
        mdc_api_url="https://dev.mozilladatacollective.com/api",
        mdc_api_key="test-key",
        base_dir=str(release_dir),
        release_type=ReleaseType.FULL,
        locales=None,
        submission_id=None,
        dry_run=False,
        verbose=False,
    )


class TestBuildJobs:
    """Tests for job building and locale detection."""

    @patch("mdc_uploader.language.all_codes")
    def test_auto_detects_locales_sorted_by_size(self, mock_all_codes, config):
        """Auto-detected locales are sorted largest-first."""
        mock_all_codes.return_value = ["ga-IE", "en", "mt"]

        spec = parse_release_name(config.release_name)
        jobs = build_jobs(config, spec)

        assert len(jobs) == 3
        assert jobs[0].locale == "en"
        assert jobs[1].locale == "ga-IE"
        assert jobs[2].locale == "mt"

    def test_explicit_locales(self, config, release_dir):
        """Explicit --locales restricts to those locales only."""
        explicit_config = UploaderConfig(
            release_name=config.release_name,
            upload_target=config.upload_target,
            mdc_api_url=config.mdc_api_url,
            mdc_api_key=config.mdc_api_key,
            base_dir=str(release_dir),
            release_type=ReleaseType.FULL,
            locales=["ga-IE"],
            submission_id=None,
            dry_run=False,
            verbose=False,
        )
        spec = parse_release_name(explicit_config.release_name)
        jobs = build_jobs(explicit_config, spec)

        assert len(jobs) == 1
        assert jobs[0].locale == "ga-IE"
        assert jobs[0].datasheet_path is not None

    @patch("mdc_uploader.language.all_codes")
    def test_missing_datasheet_is_none(self, mock_all_codes, config):
        """Locales without datasheets get datasheet_path=None."""
        mock_all_codes.return_value = ["ga-IE", "en", "mt"]

        spec = parse_release_name(config.release_name)
        jobs = build_jobs(config, spec)

        mt_job = next(j for j in jobs if j.locale == "mt")
        assert mt_job.datasheet_path is None


class TestProcessLocale:
    """Tests for single-locale upload processing."""

    @patch("mdc_uploader.pipeline.language")
    @patch("mdc_uploader.language.all_codes")
    def test_dry_run_skips_upload(self, mock_all_codes, mock_lang, config):
        """Dry run resolves language data but skips upload."""
        mock_all_codes.return_value = ["ga-IE", "en", "mt"]
        mock_lang.find.return_value = _lang_entry("ga-IE", "Irish", "Gaeilge")
        mock_lang.find_by_variant.return_value = None

        spec = parse_release_name(config.release_name)
        jobs = build_jobs(config, spec)
        ga_job = next(j for j in jobs if j.locale == "ga-IE")

        result = process_locale(ga_job, None, dry_run=True)

        assert result.status == "skipped"
        assert result.locale == "ga-IE"
        mock_lang.find.assert_called_once_with("ga-IE")

    @patch("mdc_uploader.pipeline.language")
    def test_missing_tarball_fails(self, mock_lang):
        """Missing tarball produces a failed result."""
        mock_lang.find.return_value = _lang_entry("xx", "Test", "Test")
        mock_lang.find_by_variant.return_value = None

        spec = parse_release_name("sps-corpus-3.0-2026-03-09")
        job = LocaleUploadJob(
            locale="xx",
            release_spec=spec,
            release_type=ReleaseType.FULL,
            tarball_path="/nonexistent/path.tar.gz",
            datasheet_path=None,
            file_size=0,
        )

        result = process_locale(job, None, dry_run=False)

        assert result.status == "failed"
        assert "not found" in result.error
        assert not result.retryable  # the next attempt finds the same nothing


class TestRunBatch:
    """Tests for batch upload orchestration."""

    @patch("mdc_uploader.pipeline.language")
    def test_dry_run_succeeds(self, mock_lang, config, release_dir):
        """Dry run batch completes with success (no failures)."""
        mock_lang.find.return_value = _lang_entry("ga-IE", "Test", "Test")
        mock_lang.find_by_variant.return_value = None
        mock_lang.all_codes.return_value = ["ga-IE", "en", "mt"]
        mock_lang.init.return_value = None

        dry_config = UploaderConfig(
            release_name=config.release_name,
            upload_target=config.upload_target,
            mdc_api_url=config.mdc_api_url,
            mdc_api_key="",
            base_dir=str(release_dir),
            release_type=ReleaseType.FULL,
            locales=["ga-IE"],
            submission_id=None,
            dry_run=True,
            verbose=False,
        )

        success = run_batch(dry_config)
        assert success is True


class TestTryFadvise:
    """Tests for _try_fadvise helper and its integration points."""

    def test_calls_posix_fadvise_and_closes_fd(self, tmp_path):
        """posix_fadvise is called with correct args; fd is always closed."""
        f = tmp_path / "data.bin"
        f.write_bytes(b"x" * 64)

        with patch("mdc_uploader.pipeline.os", spec=os) as mock_os:
            mock_os.open.return_value = 42
            advice = os.POSIX_FADV_DONTNEED
            _try_fadvise(str(f), advice)

            mock_os.open.assert_called_once_with(str(f), mock_os.O_RDONLY)
            mock_os.posix_fadvise.assert_called_once_with(42, 0, 0, advice)
            mock_os.close.assert_called_once_with(42)

    def test_closes_fd_on_oserror(self, tmp_path):
        """fd is closed even when posix_fadvise raises OSError."""
        f = tmp_path / "data.bin"
        f.write_bytes(b"x" * 64)

        with patch("mdc_uploader.pipeline.os", spec=os) as mock_os:
            mock_os.open.return_value = 42
            mock_os.posix_fadvise.side_effect = OSError("EINVAL")

            _try_fadvise(str(f), os.POSIX_FADV_SEQUENTIAL)

            mock_os.close.assert_called_once_with(42)

    def test_noop_when_posix_fadvise_missing(self, tmp_path):
        """No crash when posix_fadvise is unavailable (e.g. Windows)."""
        f = tmp_path / "data.bin"
        f.write_bytes(b"x" * 64)

        with patch("mdc_uploader.pipeline.os", spec=os) as mock_os:
            del mock_os.posix_fadvise

            _try_fadvise(str(f), 0)

            mock_os.open.assert_not_called()

    @patch("mdc_uploader.pipeline.language")
    @patch("mdc_uploader.pipeline.is_gcs_uri")
    @patch("mdc_uploader.pipeline._try_fadvise")
    def test_process_locale_calls_sequential_hint(
        self, mock_fadvise, mock_is_gcs, mock_lang, tmp_path
    ) -> None:
        """process_locale calls _try_fadvise(SEQUENTIAL) before a local upload."""
        tarball = tmp_path / "test-br.tar.gz"
        tarball.write_bytes(b"x" * 100)
        spec = parse_release_name("sps-corpus-3.0-2026-03-09")
        job = LocaleUploadJob(
            locale="br", release_spec=spec,
            release_type=ReleaseType.FULL,
            tarball_path=str(tarball), datasheet_path=None, file_size=100,
        )

        mock_is_gcs.return_value = False
        mock_lang.find.return_value = {
            "code": "br", "english_name": "Breton",
            "native_name": "Brezhoneg",
        }
        mock_client = MagicMock()
        mock_client.build_submission.return_value = MagicMock()
        mock_client.create_and_upload.return_value = ("sub-1", True)

        result = process_locale(job, mock_client, dry_run=False)

        assert result.status == "success"
        mock_fadvise.assert_called_once_with(
            str(tarball), os.POSIX_FADV_SEQUENTIAL,
        )

    @patch("mdc_uploader.pipeline._try_fadvise")
    def test_gcs_download_calls_dontneed_hint(
        self, mock_fadvise,
    ) -> None:
        """_local_tarball drops a GCS download from the page cache, then hints a sequential read."""
        spec = parse_release_name("sps-corpus-3.0-2026-03-09")
        job = LocaleUploadJob(
            locale="br", release_spec=spec,
            release_type=ReleaseType.FULL,
            tarball_path="tarballs/test-br.tar.gz",
            datasheet_path=None, file_size=100,
        )

        mock_blob = MagicMock()
        mock_blob.exists.return_value = True
        mock_blob.download_to_filename = MagicMock()

        mock_bucket = MagicMock()
        mock_bucket.blob.return_value = mock_blob

        mock_gcs_client = MagicMock()
        mock_gcs_client.bucket.return_value = mock_bucket

        with patch("mdc_uploader.pipeline.parse_gcs_uri", return_value=("bucket", "prefix")), \
             patch("mdc_uploader.pipeline.is_gcs_uri", return_value=True), \
             patch("google.cloud.storage.Client", return_value=mock_gcs_client):
            download = _Download()
            result_path = _local_tarball(job, "gs://bucket/prefix", download)

        assert download.path == result_path  # handed to the caller for cleanup
        assert [c.args for c in mock_fadvise.call_args_list] == [
            (result_path, os.POSIX_FADV_DONTNEED),
            (result_path, os.POSIX_FADV_SEQUENTIAL),
        ]
        shutil.rmtree(os.path.dirname(result_path))


class TestResumeProcessLocale:
    """Tests for --resume branch in process_locale."""

    @patch("mdc_uploader.pipeline.language")
    @patch("mdc_uploader.pipeline.is_gcs_uri")
    @_TARBALL_IS_THERE
    @patch("mdc_uploader.pipeline._local_tarball")
    @patch("mdc_uploader.pipeline._try_fadvise")
    def test_resume_success(
        self, mock_fadvise, mock_fetch, mock_is_gcs, mock_lang, tmp_path
    ) -> None:
        """Resume mode calls resume_and_upload and returns success."""
        tarball = tmp_path / "test-fr.tar.gz"
        tarball.write_bytes(b"x" * 200)
        spec = parse_release_name("cv-corpus-25.0-2026-03-09")
        state_file = str(tmp_path / "mdc-upload-fr.json")

        job = LocaleUploadJob(
            locale="fr", release_spec=spec,
            release_type=ReleaseType.FULL,
            tarball_path=str(tarball), datasheet_path=None, file_size=200,
            resume_state_path=state_file,
            resume_submission_id="sub-resume",
        )

        mock_fetch.side_effect = _fetches(tarball)
        mock_is_gcs.return_value = False
        mock_lang.find.return_value = {
            "code": "fr", "english_name": "French", "native_name": "Fran\u00e7ais",
        }
        mock_client = MagicMock()
        mock_client.build_submission.return_value = MagicMock()
        mock_client.resume_and_upload.return_value = ("sub-resume", True)

        result = process_locale(job, mock_client, dry_run=False)

        assert result.status == "success"
        assert result.submission_id == "sub-resume"
        mock_client.resume_and_upload.assert_called_once_with(
            file_path=str(tarball),
            submission=mock_client.build_submission.return_value,
            resume_state_path=state_file,
            submission_id="sub-resume",
        )
        # Should NOT call create_and_upload
        mock_client.create_and_upload.assert_not_called()

    @patch("mdc_uploader.pipeline.language")
    @patch("mdc_uploader.pipeline.is_gcs_uri")
    @_TARBALL_IS_THERE
    @patch("mdc_uploader.pipeline._local_tarball")
    def test_resume_missing_tarball_fails(
        self, mock_fetch, mock_is_gcs, mock_lang,
    ) -> None:
        """Resume mode with missing tarball returns failed result."""
        spec = parse_release_name("cv-corpus-25.0-2026-03-09")
        job = LocaleUploadJob(
            locale="fr", release_spec=spec,
            release_type=ReleaseType.FULL,
            tarball_path="/nonexistent.tar.gz", datasheet_path=None, file_size=0,
            resume_state_path="/state/mdc-upload-fr.json",
            resume_submission_id="sub-resume",
        )

        mock_fetch.side_effect = FileNotFoundError("Tarball not found: /nonexistent.tar.gz")
        mock_is_gcs.return_value = False
        mock_lang.find.return_value = {
            "code": "fr", "english_name": "French", "native_name": "Fran\u00e7ais",
        }

        result = process_locale(job, MagicMock(), dry_run=False)

        assert result.status == "failed"
        assert "not found" in result.error.lower()
        assert result.attempts == 0
        assert not result.retryable

    @patch("mdc_uploader.pipeline.language")
    @patch("mdc_uploader.pipeline.is_gcs_uri")
    @_TARBALL_IS_THERE
    @patch("mdc_uploader.pipeline._local_tarball")
    @patch("mdc_uploader.pipeline._try_fadvise")
    def test_resume_failure_returns_orphaned_result(
        self, mock_fadvise, mock_fetch, mock_is_gcs, mock_lang, tmp_path
    ) -> None:
        """Resume upload failure produces orphaned_draft result."""
        tarball = tmp_path / "test-fr.tar.gz"
        tarball.write_bytes(b"x" * 200)
        spec = parse_release_name("cv-corpus-25.0-2026-03-09")

        job = LocaleUploadJob(
            locale="fr", release_spec=spec,
            release_type=ReleaseType.FULL,
            tarball_path=str(tarball), datasheet_path=None, file_size=200,
            resume_state_path="/state/mdc-upload-fr.json",
            resume_submission_id="sub-resume",
        )

        mock_fetch.side_effect = _fetches(tarball)
        mock_is_gcs.return_value = False
        mock_lang.find.return_value = {
            "code": "fr", "english_name": "French", "native_name": "Fran\u00e7ais",
        }
        mock_client = MagicMock()
        mock_client.build_submission.return_value = MagicMock()
        mock_client.resume_and_upload.side_effect = OrphanedDraftError(
            "sub-resume", "resume failed", file_upload_id="fup-partial",
        )

        result = process_locale(job, mock_client, dry_run=False)

        assert result.status == "failed"
        assert result.orphaned_draft is True
        assert result.submission_id == "sub-resume"
        assert result.file_upload_id == "fup-partial"

    @patch("mdc_uploader.pipeline.language")
    @patch("mdc_uploader.pipeline.is_gcs_uri")
    @_TARBALL_IS_THERE
    @patch("mdc_uploader.pipeline._local_tarball")
    @patch("mdc_uploader.pipeline._try_fadvise")
    def test_resume_gcs_mode_cleans_its_download(
        self, mock_fadvise, mock_fetch, mock_is_gcs, mock_lang, tmp_path
    ) -> None:
        """In GCS mode, the resumed upload's temp download is cleaned up."""
        tmp_dir = tmp_path / "gcs_tmp"
        tmp_dir.mkdir()
        tarball = tmp_dir / "cv-corpus-25.0-2026-03-09-fr.tar.gz"
        tarball.write_bytes(b"x" * 200)
        spec = parse_release_name("cv-corpus-25.0-2026-03-09")

        job = LocaleUploadJob(
            locale="fr", release_spec=spec,
            release_type=ReleaseType.FULL,
            tarball_path=str(tarball), datasheet_path=None, file_size=200,
            resume_state_path="/state/mdc-upload-fr.json",
            resume_submission_id="sub-resume",
        )

        mock_fetch.side_effect = _fetches(tarball, downloaded=True)
        mock_is_gcs.return_value = True
        mock_lang.find.return_value = {
            "code": "fr", "english_name": "French", "native_name": "Fran\u00e7ais",
        }
        mock_client = MagicMock()
        mock_client.build_submission.return_value = MagicMock()
        mock_client.resume_and_upload.return_value = ("sub-resume", True)

        result = process_locale(
            job, mock_client, dry_run=False, base_dir="gs://bucket"
        )

        assert result.status == "success"
        # Tarball should be cleaned up (GCS mode cleanup)
        assert not tarball.exists()


class TestSdkStatePath:
    """Tests for _sdk_state_path helper."""

    def test_local_base_dir_uses_upload_logs(self, tmp_path) -> None:
        """Local base-dir writes state to <base_dir>/<release>/upload-logs/."""
        path = _sdk_state_path(str(tmp_path), "cv-corpus-25.0-2026-03-09", "full", "fr")
        assert "upload-logs" in path
        assert path.endswith("mdc-upload-cv-corpus-25.0-2026-03-09-full-fr.json")
        assert not os.path.isdir(os.path.dirname(path))  # dir not created until write

    def test_gcs_uri_falls_back_to_state_dir(self, tmp_path) -> None:
        """gs:// base-dir falls back to .state/."""
        state_dir = str(tmp_path / "state")
        with patch("mdc_uploader.pipeline.is_gcs_uri", return_value=True), \
             patch("mdc_uploader.pipeline.STATE_DIR", state_dir):
            path = _sdk_state_path("gs://bucket", "cv-corpus-25.0-2026-03-09", "full", "fr")
        assert path.startswith(state_dir)
        assert path.endswith("mdc-upload-cv-corpus-25.0-2026-03-09-full-fr.json")

    def test_empty_base_dir_falls_back_to_state_dir(self, tmp_path) -> None:
        """Empty base-dir falls back to .state/."""
        state_dir = str(tmp_path / "state")
        with patch("mdc_uploader.pipeline.STATE_DIR", state_dir):
            path = _sdk_state_path("", "cv-corpus-25.0-2026-03-09", "full", "fr")
        assert path.startswith(state_dir)

    def test_release_in_filename_prevents_collision(self, tmp_path) -> None:
        """Different releases produce different state filenames."""
        p1 = _sdk_state_path(str(tmp_path), "cv-corpus-25.0-2026-03-09", "full", "fr")
        p2 = _sdk_state_path(str(tmp_path), "cv-corpus-26.0-2026-06-15", "full", "fr")
        assert p1 != p2

    def test_release_type_in_filename_prevents_collision(self, tmp_path) -> None:
        """Different release types for same release produce different filenames."""
        p1 = _sdk_state_path(str(tmp_path), "cv-corpus-25.0-2026-03-09", "full", "fr")
        p2 = _sdk_state_path(str(tmp_path), "cv-corpus-25.0-2026-03-09", "licensed", "fr")
        assert p1 != p2


class TestPreserveSdkStateLocal:
    """Tests for _preserve_sdk_state_local fallback."""

    def test_copies_state_to_state_dir(self, tmp_path) -> None:
        """SDK state file next to tarball is copied to .state/."""
        tarball = tmp_path / "test-fr.tar.gz"
        tarball.write_bytes(b"x" * 10)
        sdk_state = tmp_path / "test-fr.tar.gz.mdc-upload.json"
        sdk_state.write_text('{"test": true}', encoding="utf-8")

        state_dir = str(tmp_path / "state_out")
        with patch("mdc_uploader.pipeline.STATE_DIR", state_dir):
            _preserve_sdk_state_local(str(tarball), "fr", "cv-corpus-25.0-2026-03-09", "full")

        dest = os.path.join(state_dir, "mdc-upload-cv-corpus-25.0-2026-03-09-full-fr.json")
        assert os.path.exists(dest)

    def test_noop_when_no_state_file(self, tmp_path) -> None:
        """No error when SDK state file doesn't exist."""
        tarball = tmp_path / "test-fr.tar.gz"
        tarball.write_bytes(b"x" * 10)

        # Should not raise
        _preserve_sdk_state_local(str(tarball), "fr", "cv-corpus-25.0-2026-03-09", "full")

    def test_oserror_is_nonfatal(self, tmp_path) -> None:
        """OSError during copy is logged but doesn't raise."""
        tarball = tmp_path / "test-fr.tar.gz"
        tarball.write_bytes(b"x" * 10)
        sdk_state = tmp_path / "test-fr.tar.gz.mdc-upload.json"
        sdk_state.write_text('{"test": true}', encoding="utf-8")

        # Point to a non-writable dir
        with patch("mdc_uploader.pipeline.STATE_DIR", "/proc/nonexistent"):
            _preserve_sdk_state_local(str(tarball), "fr", "cv-corpus-25.0-2026-03-09", "full")
        # Should not raise


class TestGcsTempCleanup:
    """Tests for GCS temp file preservation on failure."""

    def _make_gcs_job(
        self, tmp_path, locale: str = "br"
    ) -> tuple[LocaleUploadJob, str, str]:
        """Create a job with a real temp tarball simulating GCS download.

        Returns (job, tarball_path, tmp_dir).
        """
        # Simulate a GCS-downloaded temp directory
        tmp_dir = str(tmp_path / "gcs_tmp")
        os.makedirs(tmp_dir, exist_ok=True)
        tarball = os.path.join(tmp_dir, f"test-{locale}.tar.gz")
        with open(tarball, "wb") as f:
            f.write(b"x" * 100)

        spec = parse_release_name("sps-corpus-3.0-2026-03-09")
        job = LocaleUploadJob(
            locale=locale,
            release_spec=spec,
            release_type=ReleaseType.FULL,
            tarball_path=tarball,
            datasheet_path=None,
            file_size=100,
        )
        return job, tarball, tmp_dir

    @patch("mdc_uploader.pipeline.language")
    @patch("mdc_uploader.pipeline.is_gcs_uri")
    @_TARBALL_IS_THERE
    @patch("mdc_uploader.pipeline._local_tarball")
    def test_deletes_tarball_on_failure(
        self, mock_fetch, mock_is_gcs, mock_lang, tmp_path
    ) -> None:
        """On failure, temp tarball is deleted to save disk."""
        job, tarball, tmp_dir = self._make_gcs_job(tmp_path)

        mock_fetch.side_effect = _fetches(tarball, downloaded=True)
        mock_is_gcs.return_value = True
        mock_lang.find.return_value = {
            "code": "br", "english_name": "Breton",
            "native_name": "Brezhoneg",
        }

        mock_client = MagicMock()
        mock_client.build_submission.return_value = MagicMock()
        mock_client.create_and_upload.side_effect = RuntimeError(
            "400 Bad Request"
        )

        result = process_locale(
            job, mock_client, dry_run=False, base_dir="gs://bucket"
        )

        assert result.status == "failed"
        assert not os.path.exists(tarball), "Tarball must be deleted"

    @pytest.mark.parametrize(
        ("error", "retryable"),
        [
            # 401 whose message also reads like a transient error: the type decides.
            (AuthenticationError("Authentication failed. connection timeout"), False),
            (PermissionError("Access denied"), False),  # 403
            (FileNotFoundError("Resource not found: GET https://m/api/x/cm503a"), False),  # 404
            (ResourceRemovedError("Resource no longer available"), False),  # 410
            (GCSNotFound("No such object: b/cv-corpus-25.0-2026-03-09/br.tar.gz"), False),
            (GCSForbidden("Access denied to bucket b"), False),
            (RuntimeError("503 Service Unavailable"), True),
        ],
    )
    @patch("mdc_uploader.pipeline.language")
    @patch("mdc_uploader.pipeline.is_gcs_uri")
    @_TARBALL_IS_THERE
    @patch("mdc_uploader.pipeline._local_tarball")
    def test_failure_says_whether_a_retry_can_help(
        self, mock_fetch, mock_is_gcs, mock_lang, tmp_path, error, retryable,
    ) -> None:
        """A refused key or access, or a missing resource, fails the same way every time."""
        job, tarball, _ = self._make_gcs_job(tmp_path)
        mock_fetch.side_effect = _fetches(tarball, downloaded=True)
        mock_is_gcs.return_value = True
        mock_lang.find.return_value = {
            "code": "br", "english_name": "Breton", "native_name": "Brezhoneg",
        }
        mock_client = MagicMock()
        mock_client.build_submission.return_value = MagicMock()
        mock_client.create_and_upload.side_effect = error  # draft creation refused

        result = process_locale(job, mock_client, dry_run=False, base_dir="gs://bucket")

        assert result.status == "failed"
        assert result.permanent_error is not retryable
        assert result.retryable is retryable

    @patch("mdc_uploader.pipeline.language")
    @patch("mdc_uploader.pipeline.is_gcs_uri")
    @_TARBALL_IS_THERE
    @patch("mdc_uploader.pipeline._local_tarball")
    def test_cleans_temp_on_success(
        self, mock_fetch, mock_is_gcs, mock_lang, tmp_path
    ) -> None:
        """On success, temp tarball and dir are cleaned up."""
        job, tarball, tmp_dir = self._make_gcs_job(tmp_path)

        mock_fetch.side_effect = _fetches(tarball, downloaded=True)
        mock_is_gcs.return_value = True
        mock_lang.find.return_value = {
            "code": "br", "english_name": "Breton",
            "native_name": "Brezhoneg",
        }

        mock_client = MagicMock()
        mock_client.build_submission.return_value = MagicMock()
        mock_client.create_and_upload.return_value = ("sub-123", True)

        result = process_locale(
            job, mock_client, dry_run=False, base_dir="gs://bucket"
        )

        assert result.status == "success"
        assert not os.path.exists(tarball), "Tarball should be cleaned"
        assert not os.path.isdir(tmp_dir), "Temp dir should be cleaned"

    @patch("mdc_uploader.pipeline.language")
    @patch("mdc_uploader.pipeline.is_gcs_uri", return_value=True)
    @_TARBALL_IS_THERE
    def test_streaming_forwards_part_workers_and_slots(
        self, _mock_is_gcs, mock_lang, tmp_path
    ) -> None:
        """process_locale hands its part settings to stream_and_upload."""
        job, _, _ = self._make_gcs_job(tmp_path)
        mock_lang.find.return_value = {
            "code": "br", "english_name": "Breton", "native_name": "Brezhoneg",
        }
        mock_client = MagicMock()
        mock_client.stream_and_upload.return_value = ("sub-9", True)
        slots = threading.BoundedSemaphore(4)

        with patch("mdc_uploader.pipeline._sdk_state_path",
                   return_value=str(tmp_path / "s" / "state.json")):
            result = process_locale(
                job, mock_client, dry_run=False, base_dir="gs://bucket/prefix",
                use_streaming=True, part_workers=4, part_slots=slots,
            )

        assert result.status == "success"
        kwargs = mock_client.stream_and_upload.call_args.kwargs
        assert kwargs["bucket_name"] == "bucket"
        assert kwargs["max_workers"] == 4
        assert kwargs["part_slots"] is slots

    @patch("mdc_uploader.pipeline.STATE_DIR")
    @patch("mdc_uploader.pipeline.language")
    @patch("mdc_uploader.pipeline.is_gcs_uri")
    @_TARBALL_IS_THERE
    @patch("mdc_uploader.pipeline._local_tarball")
    def test_copies_mdc_state_to_state_dir_on_failure(
        self, mock_fetch, mock_is_gcs, mock_lang,
        mock_state_dir, tmp_path,
    ) -> None:
        """On failure, .mdc-upload.json is copied to .state/ with locale name."""
        state_dir = str(tmp_path / "state_out")
        mock_state_dir.__str__ = lambda _s: state_dir
        # patch the actual string value used in the function
        mock_state_dir.__fspath__ = lambda _s: state_dir

        job, tarball, tmp_dir = self._make_gcs_job(tmp_path)

        state_file = os.path.join(
            tmp_dir, f"test-{job.locale}.tar.gz.mdc-upload.json"
        )
        with open(state_file, "w", encoding="utf-8") as f:
            f.write('{"test": true}')

        mock_fetch.side_effect = _fetches(tarball, downloaded=True)
        mock_is_gcs.return_value = True
        mock_lang.find.return_value = {
            "code": "br", "english_name": "Breton",
            "native_name": "Brezhoneg",
        }

        mock_client = MagicMock()
        mock_client.build_submission.return_value = MagicMock()
        mock_client.create_and_upload.side_effect = RuntimeError("fail")

        with patch("mdc_uploader.pipeline.STATE_DIR", state_dir):
            process_locale(
                job, mock_client, dry_run=False, base_dir="gs://bucket"
            )

        assert not os.path.exists(tarball), "Tarball must be deleted"
        assert not os.path.exists(state_file), "Original state file moved to .state/"
        copied = os.path.join(
            state_dir, "mdc-upload-sps-corpus-3.0-2026-03-09-full-br.json"
        )
        assert os.path.exists(copied), "State file copied to .state/"
        from pathlib import Path  # pylint: disable=import-outside-toplevel

        assert "test" in Path(copied).read_text(encoding="utf-8")

    @patch("mdc_uploader.pipeline.language")
    @patch("mdc_uploader.pipeline.is_gcs_uri")
    @_TARBALL_IS_THERE
    @patch("mdc_uploader.pipeline._local_tarball")
    def test_orphaned_draft_captures_file_upload_id(
        self, mock_fetch, mock_is_gcs, mock_lang, tmp_path
    ) -> None:
        """OrphanedDraftError result carries file_upload_id."""
        job, tarball, _ = self._make_gcs_job(tmp_path)

        mock_fetch.side_effect = _fetches(tarball, downloaded=True)
        mock_is_gcs.return_value = True
        mock_lang.find.return_value = {
            "code": "br", "english_name": "Breton",
            "native_name": "Brezhoneg",
        }

        mock_client = MagicMock()
        mock_client.build_submission.return_value = MagicMock()
        mock_client.create_and_upload.side_effect = OrphanedDraftError(
            "sub-X", "metadata failed", file_upload_id="fup-X",
        )

        result = process_locale(
            job, mock_client, dry_run=False, base_dir="gs://bucket"
        )

        assert result.status == "failed"
        assert result.orphaned_draft is True
        assert result.submission_id == "sub-X"
        assert result.file_upload_id == "fup-X"


    @staticmethod
    def _gcs(tmp_path, *, exists: bool = True, download_error: Exception | None = None):
        """Patch GCS: the blob, its download into a temp dir under tmp_path; returns the
        patches, the dir and the blob."""
        tmp_dir = tmp_path / "download"

        def download_to_filename(path):
            with open(path, "wb") as f:
                f.write(b"partial")  # a failed download can leave part of the file
            if download_error is not None:
                raise download_error
            with open(path, "ab") as f:
                f.write(b"-rest")

        blob = MagicMock()
        blob.exists.return_value = exists
        blob.download_to_filename.side_effect = download_to_filename
        gcs_client = MagicMock()
        gcs_client.bucket.return_value.blob.return_value = blob

        def mkdtemp():
            tmp_dir.mkdir()
            return str(tmp_dir)

        stack = ExitStack()
        stack.enter_context(patch("google.cloud.storage.Client", return_value=gcs_client))
        stack.enter_context(patch("mdc_uploader.pipeline.tempfile.mkdtemp", side_effect=mkdtemp))
        return stack, tmp_dir, blob

    def _gcs_job(self, **kw) -> LocaleUploadJob:
        return LocaleUploadJob(
            locale="br",
            release_spec=parse_release_name("sps-corpus-3.0-2026-03-09"),
            release_type=ReleaseType.FULL,
            tarball_path="tarballs/br.tar.gz",
            datasheet_path=None,
            file_size=100,
            **kw,
        )

    @patch("mdc_uploader.pipeline.language")
    def test_missing_blob_is_not_retried(self, mock_lang, tmp_path) -> None:
        mock_lang.find.return_value = _lang_entry("br", "Breton", "Brezhoneg")
        stack, tmp_dir, _ = self._gcs(tmp_path, exists=False)
        with stack:
            result = process_locale(self._gcs_job(), MagicMock(), dry_run=False, base_dir="gs://b")

        assert result.status == "failed"
        assert "GCS blob not found" in result.error
        assert not result.retryable
        assert not tmp_dir.exists()

    @patch("mdc_uploader.pipeline.language")
    def test_dropped_download_is_retried_and_leaves_nothing(self, mock_lang, tmp_path) -> None:
        mock_lang.find.return_value = _lang_entry("br", "Breton", "Brezhoneg")
        stack, tmp_dir, _ = self._gcs(tmp_path, download_error=ConnectionError("connection reset"))
        with stack:
            result = process_locale(self._gcs_job(), MagicMock(), dry_run=False, base_dir="gs://b")

        assert result.status == "failed"
        assert "connection reset" in result.error
        assert result.retryable  # the next attempt may get through
        assert not tmp_dir.exists(), "the partial download must be removed"

    @patch("mdc_uploader.pipeline.language")
    def test_failed_resume_removes_its_download(self, mock_lang, tmp_path) -> None:
        """The download is the locale's from the moment it is complete, whatever fails next."""
        mock_lang.find.return_value = _lang_entry("br", "Breton", "Brezhoneg")
        client = MagicMock()
        client.resume_and_upload.side_effect = RuntimeError("503 Service Unavailable")
        job = self._gcs_job(
            resume_state_path=str(tmp_path / "state.json"), resume_submission_id="sub-1",
        )
        stack, tmp_dir, _ = self._gcs(tmp_path)
        with stack:
            result = process_locale(job, client, dry_run=False, base_dir="gs://b")

        assert result.status == "failed"
        client.resume_and_upload.assert_called_once()
        assert not tmp_dir.exists(), "a failed resume must not leave its tarball on disk"

    @pytest.mark.parametrize("streaming", [False, True], ids=["no-stream", "stream"])
    @patch("mdc_uploader.pipeline.language")
    def test_dry_run_downloads_nothing(self, mock_lang, streaming, tmp_path) -> None:
        """A dry run checks the tarball is there and stops: no download, in either mode."""
        mock_lang.find.return_value = _lang_entry("br", "Breton", "Brezhoneg")
        stack, tmp_dir, blob = self._gcs(tmp_path)
        with stack:
            result = process_locale(
                self._gcs_job(), None, dry_run=True, base_dir="gs://b", use_streaming=streaming,
            )

        assert result.status == "skipped"
        blob.exists.assert_called_once_with()
        blob.download_to_filename.assert_not_called()
        assert not tmp_dir.exists()

    @pytest.mark.parametrize("streaming", [False, True], ids=["no-stream", "stream"])
    @patch("mdc_uploader.pipeline.language")
    def test_dry_run_reports_a_missing_blob(self, mock_lang, streaming, tmp_path) -> None:
        mock_lang.find.return_value = _lang_entry("br", "Breton", "Brezhoneg")
        stack, _, _ = self._gcs(tmp_path, exists=False)
        with stack:
            result = process_locale(
                self._gcs_job(), None, dry_run=True, base_dir="gs://b", use_streaming=streaming,
            )

        assert result.status == "failed"
        assert "GCS blob not found" in result.error

    @patch("mdc_uploader.pipeline.language")
    def test_missing_blob_fails_before_a_draft_exists(self, mock_lang, tmp_path) -> None:
        """Streaming used to find a missing blob only inside the upload, after creating
        its draft: an orphaned draft. Now nothing is created."""
        mock_lang.find.return_value = _lang_entry("br", "Breton", "Brezhoneg")
        client = MagicMock()
        stack, _, _ = self._gcs(tmp_path, exists=False)
        with stack:
            result = process_locale(
                self._gcs_job(), client, dry_run=False, base_dir="gs://b", use_streaming=True,
            )

        assert result.status == "failed"
        assert not result.orphaned_draft
        assert not result.retryable
        client.stream_and_upload.assert_not_called()
        client.create_and_upload.assert_not_called()


class TestRunBatchConcurrency:
    """Tests for parallel execution, auto-retry, and orphaned-draft handling."""

    def _make_config(self, tmp_path, jobs=2, no_stream=False, dry_run=False):
        """Build a minimal UploaderConfig for batch tests."""
        base = str(tmp_path / "base")
        release = "cv-corpus-25.0-2026-03-09"
        release_dir = os.path.join(base, release)
        os.makedirs(release_dir, exist_ok=True)
        # Create tarballs so build_jobs finds them
        for loc in ("aa", "bb"):
            with open(
                os.path.join(release_dir, f"{release}-{loc}.tar.gz"), "wb"
            ) as f:
                f.write(b"x" * 100)

        return UploaderConfig(
            release_name=release,
            upload_target="dev",
            mdc_api_url="http://test",
            mdc_api_key="test-key",
            base_dir=base,
            release_type=ReleaseType.FULL,
            locales=["aa", "bb"],
            submission_id=None,
            dry_run=dry_run,
            verbose=False,
            jobs=jobs,
            no_stream=no_stream,
        )

    @patch("mdc_uploader.pipeline.save_logs_to_storage")
    @patch("mdc_uploader.pipeline.language")
    @patch("mdc_uploader.pipeline.process_locale")
    @patch("mdc_uploader.pipeline.build_jobs")
    @patch("mdc_uploader.pipeline.is_gcs_uri", return_value=True)
    def test_part_workers_by_size_with_one_shared_cap(
        self, _mock_gcs, mock_build, mock_process, mock_lang, _mock_save,
        tmp_path,
    ) -> None:
        """Large tarballs get --part-workers, small ones 1; all share one memory cap."""
        mock_lang.init.return_value = None
        config = self._make_config(tmp_path, jobs=2)

        from mdc_uploader.models import UploadResult

        gib = 1024**3
        spec = parse_release_name(config.release_name)
        mock_build.return_value = [
            LocaleUploadJob(
                locale=loc, release_spec=spec,
                release_type=ReleaseType.FULL,
                tarball_path=f"/fake/{loc}.tar.gz",
                datasheet_path=None, file_size=size,
            )
            for loc, size in (("big", 20 * gib), ("edge", 10 * gib), ("small", gib))
        ]
        mock_process.side_effect = lambda job, *a, **kw: UploadResult(
            locale=job.locale, status="success", size_bytes=job.file_size,
            duration_seconds=0.1, attempts=1,
        )

        assert run_batch(config) is True

        calls = {c.args[0].locale: c.kwargs for c in mock_process.call_args_list}
        assert calls["big"]["part_workers"] == 4
        assert calls["edge"]["part_workers"] == 4  # threshold is inclusive
        assert calls["small"]["part_workers"] == 1
        slots = {id(kw["part_slots"]) for kw in calls.values()}
        assert len(slots) == 1  # one cap for the whole batch
        assert calls["big"]["part_slots"]._value == 24  # all slots back after the batch

    @patch("mdc_uploader.pipeline.save_logs_to_storage")
    @patch("mdc_uploader.pipeline.language")
    @patch("mdc_uploader.pipeline.process_locale")
    @patch("mdc_uploader.pipeline.build_jobs")
    @patch("mdc_uploader.pipeline.is_gcs_uri", return_value=True)
    def test_parallel_processes_all_locales(
        self, _mock_gcs, mock_build, mock_process, mock_lang, _mock_save,
        tmp_path,
    ) -> None:
        """With -j 2 and streaming, both locales are processed."""
        mock_lang.init.return_value = None
        config = self._make_config(tmp_path, jobs=2)

        from mdc_uploader.models import UploadResult

        spec = parse_release_name(config.release_name)
        mock_build.return_value = [
            LocaleUploadJob(
                locale=loc, release_spec=spec,
                release_type=ReleaseType.FULL,
                tarball_path=f"/fake/{loc}.tar.gz",
                datasheet_path=None, file_size=100,
            )
            for loc in ("aa", "bb")
        ]
        mock_process.side_effect = lambda job, *a, **kw: UploadResult(
            locale=job.locale, status="success", size_bytes=100,
            duration_seconds=0.1, attempts=1,
        )

        success = run_batch(config)

        assert success is True
        assert mock_process.call_count == 2

    @patch("mdc_uploader.pipeline.save_logs_to_storage")
    @patch("mdc_uploader.pipeline.language")
    @patch("mdc_uploader.pipeline.process_locale")
    def test_retry_on_transient_failure(
        self, mock_process, mock_lang, _mock_save, tmp_path,
    ) -> None:
        """Transient failure is retried up to 3 times."""
        mock_lang.init.return_value = None
        config = self._make_config(tmp_path, jobs=1)

        from mdc_uploader.models import UploadResult

        call_count = {"aa": 0, "bb": 0}

        def side_effect(job, *a, **kw):
            call_count[job.locale] += 1
            if job.locale == "aa" and call_count["aa"] < 3:
                return UploadResult(
                    locale=job.locale, status="failed",
                    error="transient", size_bytes=100,
                    duration_seconds=0.1, attempts=1,
                )
            return UploadResult(
                locale=job.locale, status="success",
                size_bytes=100, duration_seconds=0.1, attempts=1,
            )

        mock_process.side_effect = side_effect

        success = run_batch(config)

        assert success is True
        # aa retried 3 times (fail, fail, success), bb once
        assert call_count["aa"] == 3
        assert call_count["bb"] == 1

    @patch("mdc_uploader.pipeline.save_logs_to_storage")
    @patch("mdc_uploader.pipeline.language")
    @patch("mdc_uploader.pipeline.process_locale")
    def test_orphaned_draft_not_retried(
        self, mock_process, mock_lang, _mock_save, tmp_path,
    ) -> None:
        """OrphanedDraftError result is not retried (breaks immediately)."""
        mock_lang.init.return_value = None
        config = self._make_config(tmp_path, jobs=1)

        from mdc_uploader.models import UploadResult

        call_count = {"aa": 0, "bb": 0}

        def side_effect(job, *a, **kw):
            call_count[job.locale] += 1
            if job.locale == "aa":
                return UploadResult(
                    locale=job.locale, status="failed",
                    error="orphaned", orphaned_draft=True,
                    submission_id="sub-orphan",
                    size_bytes=100, duration_seconds=0.1, attempts=1,
                )
            return UploadResult(
                locale=job.locale, status="success",
                size_bytes=100, duration_seconds=0.1, attempts=1,
            )

        mock_process.side_effect = side_effect

        success = run_batch(config)

        assert success is False  # aa failed
        # aa called only once -- orphaned draft breaks retry loop
        assert call_count["aa"] == 1
        assert call_count["bb"] == 1

    @patch("mdc_uploader.pipeline.save_logs_to_storage")
    @patch("mdc_uploader.pipeline.language")
    @patch("mdc_uploader.pipeline.process_locale")
    def test_permanent_error_not_retried(
        self, mock_process, mock_lang, _mock_save, tmp_path,
    ) -> None:
        """A revoked key fails each locale once, not three times."""
        mock_lang.init.return_value = None
        config = self._make_config(tmp_path, jobs=1)

        from mdc_uploader.models import UploadResult

        call_count = {"aa": 0, "bb": 0}

        def side_effect(job, *a, **kw):
            call_count[job.locale] += 1
            return UploadResult(
                locale=job.locale, status="failed",
                error="Authentication failed", permanent_error=True,
                size_bytes=100, duration_seconds=0.1,
            )

        mock_process.side_effect = side_effect

        success = run_batch(config)

        assert success is False
        assert call_count == {"aa": 1, "bb": 1}

    @patch("mdc_uploader.pipeline.save_logs_to_storage")
    @patch("mdc_uploader.pipeline.language")
    @patch("mdc_uploader.pipeline.process_locale")
    def test_no_stream_forces_sequential(
        self, mock_process, mock_lang, _mock_save, tmp_path,
    ) -> None:
        """--no-stream with -j 4 still runs sequentially."""
        mock_lang.init.return_value = None
        config = self._make_config(tmp_path, jobs=4, no_stream=True)

        from mdc_uploader.models import UploadResult

        order = []

        def side_effect(job, *a, **kw):
            order.append(job.locale)
            return UploadResult(
                locale=job.locale, status="success",
                size_bytes=100, duration_seconds=0.1, attempts=1,
            )

        mock_process.side_effect = side_effect

        success = run_batch(config)

        assert success is True
        # Sequential: locales processed in order
        assert order == ["aa", "bb"]
