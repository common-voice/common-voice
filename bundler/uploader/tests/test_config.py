"""Tests for config.py -- UploaderConfig.from_cli and validation."""

from __future__ import annotations

import pytest

from mdc_uploader.config import UploaderConfig
from mdc_uploader.models import ReleaseType


class TestResumeValidation:
    """Tests for __post_init__ resume invariants."""

    def test_resume_fields_must_be_both_or_none(self) -> None:
        """Setting only one resume field raises ValueError."""
        with pytest.raises(ValueError, match="both be set"):
            UploaderConfig(
                release_name="cv-corpus-25.0-2026-03-09",
                upload_target="dev",
                mdc_api_url="http://test",
                mdc_api_key="test",
                base_dir="/gcs",
                release_type=ReleaseType.FULL,
                locales=["fr"],
                submission_id=None,
                dry_run=False,
                verbose=False,
                resume_state_path="/state/file.json",
                resume_submission_id=None,  # mismatch
            )

    def test_resume_requires_single_locale(self) -> None:
        """Resume mode with multiple locales raises ValueError."""
        with pytest.raises(ValueError, match="exactly one locale"):
            UploaderConfig(
                release_name="cv-corpus-25.0-2026-03-09",
                upload_target="dev",
                mdc_api_url="http://test",
                mdc_api_key="test",
                base_dir="/gcs",
                release_type=ReleaseType.FULL,
                locales=["fr", "en"],
                submission_id=None,
                dry_run=False,
                verbose=False,
                resume_state_path="/state/file.json",
                resume_submission_id="sub-123",
            )

    def test_resume_rejects_auto_detect_locales(self) -> None:
        """Resume mode with locales=None raises ValueError."""
        with pytest.raises(ValueError, match="exactly one locale"):
            UploaderConfig(
                release_name="cv-corpus-25.0-2026-03-09",
                upload_target="dev",
                mdc_api_url="http://test",
                mdc_api_key="test",
                base_dir="/gcs",
                release_type=ReleaseType.FULL,
                locales=None,
                submission_id=None,
                dry_run=False,
                verbose=False,
                resume_state_path="/state/file.json",
                resume_submission_id="sub-123",
            )

    def test_resume_rejects_dry_run(self) -> None:
        """Resume mode with dry_run=True raises ValueError."""
        with pytest.raises(ValueError, match="dry_run"):
            UploaderConfig(
                release_name="cv-corpus-25.0-2026-03-09",
                upload_target="dev",
                mdc_api_url="http://test",
                mdc_api_key="test",
                base_dir="/gcs",
                release_type=ReleaseType.FULL,
                locales=["fr"],
                submission_id=None,
                dry_run=True,
                verbose=False,
                resume_state_path="/state/file.json",
                resume_submission_id="sub-123",
            )

    def test_valid_resume_config(self) -> None:
        """Valid resume config with both fields and one locale passes."""
        config = UploaderConfig(
            release_name="cv-corpus-25.0-2026-03-09",
            upload_target="dev",
            mdc_api_url="http://test",
            mdc_api_key="test",
            base_dir="/gcs",
            release_type=ReleaseType.FULL,
            locales=["fr"],
            submission_id=None,
            dry_run=False,
            verbose=False,
            resume_state_path="/state/file.json",
            resume_submission_id="sub-123",
        )
        assert config.resume_state_path == "/state/file.json"


class TestUploaderConfigFromCli:
    """Tests for UploaderConfig.from_cli factory method."""

    def test_space_separated_locales(self) -> None:
        """Locales string is split on whitespace."""
        config = UploaderConfig.from_cli(
            release="cv-corpus-25.0-2026-03-09",
            upload_target="dev",
            base_dir="/gcs",
            release_type="full",
            locales="en  de  ga-IE",
            submission_id=None,
            dry_run=False,
            verbose=False,
            mdc_api_key="test",
            mdc_api_url=None,
        )
        assert config.locales == ["en", "de", "ga-IE"]

    def test_single_locale(self) -> None:
        """Single locale string works."""
        config = UploaderConfig.from_cli(
            release="cv-corpus-25.0-2026-03-09",
            upload_target="dev",
            base_dir=None,
            release_type="full",
            locales="en",
            submission_id=None,
            dry_run=False,
            verbose=False,
            mdc_api_key="test",
            mdc_api_url=None,
        )
        assert config.locales == ["en"]

    def test_none_locales_auto_detect(self) -> None:
        """None locales means auto-detect."""
        config = UploaderConfig.from_cli(
            release="cv-corpus-25.0-2026-03-09",
            upload_target="dev",
            base_dir=None,
            release_type="full",
            locales=None,
            submission_id=None,
            dry_run=False,
            verbose=False,
            mdc_api_key="test",
            mdc_api_url=None,
        )
        assert config.locales is None

    def test_default_base_dir(self, monkeypatch) -> None:
        """Default base_dir is /gcs when not specified and no bucket env set."""
        monkeypatch.delenv("DATASETS_BUNDLER_BUCKET_NAME", raising=False)
        config = UploaderConfig.from_cli(
            release="cv-corpus-25.0-2026-03-09",
            upload_target="dev",
            base_dir=None,
            release_type="full",
            locales=None,
            submission_id=None,
            dry_run=False,
            verbose=False,
            mdc_api_key="test",
            mdc_api_url=None,
        )
        assert config.base_dir == "/gcs"

    def test_custom_api_url(self) -> None:
        """Custom MDC API URL overrides the default for the target."""
        config = UploaderConfig.from_cli(
            release="cv-corpus-25.0-2026-03-09",
            upload_target="dev",
            base_dir=None,
            release_type="full",
            locales=None,
            submission_id=None,
            dry_run=False,
            verbose=False,
            mdc_api_key="test",
            mdc_api_url="https://custom.api.example.com",
        )
        assert config.mdc_api_url == "https://custom.api.example.com"

    def test_release_type_parsing(self) -> None:
        """Release type string is parsed to ReleaseType enum."""
        config = UploaderConfig.from_cli(
            release="cv-corpus-25.0-2026-03-09",
            upload_target="prod",
            base_dir=None,
            release_type="licensed",
            locales=None,
            submission_id=None,
            dry_run=False,
            verbose=False,
            mdc_api_key="test",
            mdc_api_url=None,
        )
        assert config.release_type == ReleaseType.LICENSED
        assert config.upload_target == "prod"

    def test_locales_trimmed(self) -> None:
        """Whitespace in locale strings is trimmed."""
        config = UploaderConfig.from_cli(
            release="cv-corpus-25.0-2026-03-09",
            upload_target="dev",
            base_dir=None,
            release_type="full",
            locales="  en   de  ",
            submission_id=None,
            dry_run=False,
            verbose=False,
            mdc_api_key="test",
            mdc_api_url=None,
        )
        assert config.locales == ["en", "de"]

    def test_jobs_default(self) -> None:
        """Default jobs is 4."""
        config = UploaderConfig.from_cli(
            release="cv-corpus-25.0-2026-03-09",
            upload_target="dev",
            base_dir=None,
            release_type="full",
            locales=None,
            submission_id=None,
            dry_run=False,
            verbose=False,
            mdc_api_key="test",
            mdc_api_url=None,
        )
        assert config.jobs == 4

    def test_jobs_custom(self) -> None:
        """Custom jobs value is passed through."""
        config = UploaderConfig.from_cli(
            release="cv-corpus-25.0-2026-03-09",
            upload_target="dev",
            base_dir=None,
            release_type="full",
            locales=None,
            submission_id=None,
            dry_run=False,
            verbose=False,
            jobs=8,
            mdc_api_key="test",
            mdc_api_url=None,
        )
        assert config.jobs == 8

    def test_no_stream_default_false(self) -> None:
        """Default no_stream is False."""
        config = UploaderConfig.from_cli(
            release="cv-corpus-25.0-2026-03-09",
            upload_target="dev",
            base_dir=None,
            release_type="full",
            locales=None,
            submission_id=None,
            dry_run=False,
            verbose=False,
            mdc_api_key="test",
            mdc_api_url=None,
        )
        assert config.no_stream is False

    def test_no_stream_set(self) -> None:
        """no_stream=True is passed through."""
        config = UploaderConfig.from_cli(
            release="cv-corpus-25.0-2026-03-09",
            upload_target="dev",
            base_dir=None,
            release_type="full",
            locales=None,
            submission_id=None,
            dry_run=False,
            verbose=False,
            no_stream=True,
            mdc_api_key="test",
            mdc_api_url=None,
        )
        assert config.no_stream is True


class TestPartWorkers:
    """Streaming: parallel parts only for large tarballs."""

    @staticmethod
    def _config(**kwargs) -> UploaderConfig:
        return UploaderConfig.from_cli(
            release="cv-corpus-25.0-2026-03-09",
            upload_target="dev",
            base_dir=None,
            release_type="full",
            locales=None,
            submission_id=None,
            dry_run=False,
            verbose=False,
            mdc_api_key="test",
            mdc_api_url=None,
            **kwargs,
        )

    def test_defaults(self) -> None:
        config = self._config()
        assert (config.part_workers, config.part_workers_min_gb, config.max_parts_in_memory) == (
            4, 10.0, 24,
        )

    def test_threshold_is_inclusive_gib(self) -> None:
        config = self._config(part_workers=6, part_workers_min_gb=2.5)
        gib = 1024**3
        assert config.part_workers_for(int(2.5 * gib)) == 6
        assert config.part_workers_for(int(2.5 * gib) - 1) == 1
        assert config.part_workers_for(0) == 1

    def test_zero_threshold_applies_to_all(self) -> None:
        assert self._config(part_workers_min_gb=0).part_workers_for(1) == 4

    @pytest.mark.parametrize(
        "kwargs",
        [{"part_workers": 0}, {"part_workers_min_gb": -1}, {"max_parts_in_memory": 0}],
    )
    def test_rejects_invalid(self, kwargs) -> None:
        with pytest.raises(ValueError):
            self._config(**kwargs)
