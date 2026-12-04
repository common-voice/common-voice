"""Constants for the MDC uploader."""

from mdc_uploader.typedef import DescriptionTemplate, MDCTarget

MDC_API_URLS: dict[MDCTarget, str] = {
    "dev": "https://dev.mozilladatacollective.com/api",
    "prod": "https://mozilladatacollective.com/api",
}

# Common Voice language data API
CV_API_URL = "https://commonvoice.mozilla.org/api/v1/languagedata"

# Default GCSFuse mount point
DEFAULT_BASE_DIR = "/gcs"

# MDC metadata constants
POINT_OF_CONTACT_NAME = "Mozilla Foundation"
POINT_OF_CONTACT_EMAIL = "commonvoice@mozilla.com"

FORBIDDEN_USAGE = (
    "It is forbidden to attempt to determine the identity of speakers in the "
    "Common Voice datasets. It is forbidden to re-host or re-share this dataset."
)

INTENDED_USAGE = (
    "This dataset is intended to be used for training and evaluating automatic "
    "speech recognition (ASR) models. It may also be used for applications "
    "relating to computer-aided language learning (CALL) and language or "
    "heritage revitalisation."
)

ADDITIONAL_CONDITIONS = (
    "Common Voice datasets are updated quarterly. "
    "Each new release removes data from contributors who have asked to be deleted. "
    "By downloading, you agree to replace older versions with the latest release "
    "once it is published."
)
RESTRICTIONS = "Do not use this dataset to clone or imitate any speaker's voice."

# Description templates per modality
DESCRIPTIONS: dict[str, DescriptionTemplate] = {
    "scs": {
        "short": "A collection of read speech recordings in {english}.",
        "long": "A collection of read speech recordings in {english} ({native}).",
    },
    "sps": {
        "short": "A collection of spontaneous responses to questions in {english}.",
        "long": "A collection of spontaneous responses to questions in {english} ({native}).",
    },
}

# Multipart part size. The client chooses it (since SDK 0.8 the server takes the client's
# size and sends none back); every upload path uses this one value, and the batch-wide cap
# on parts in memory (--max-parts-in-memory) counts parts of this size.
UPLOAD_PART_SIZE = 256 * 1024 * 1024

# Max Retry-After value (seconds) before giving up on a 429
MAX_RETRY_AFTER_SECONDS = 3600
