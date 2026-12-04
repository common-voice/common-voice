"""Type stubs for datacollective SDK v0.8.1."""

from datacollective.datasets import get_dataset_details as get_dataset_details
from datacollective.errors import AuthenticationError as AuthenticationError
from datacollective.errors import RateLimitError as RateLimitError
from datacollective.errors import ResourceRemovedError as ResourceRemovedError
from datacollective.models import DatasetDetails as DatasetDetails
from datacollective.models import DatasetSubmission as DatasetSubmission
from datacollective.models import License as License
from datacollective.models import Task as Task
from datacollective.models import Visibility as Visibility
from datacollective.submissions import (
    create_submission_draft as create_submission_draft,
)
from datacollective.submissions import (
    create_submission_with_upload as create_submission_with_upload,
)
from datacollective.submissions import delete_submission as delete_submission
from datacollective.submissions import submit_submission as submit_submission
from datacollective.submissions import update_submission as update_submission
from datacollective.upload import upload_dataset_file as upload_dataset_file
from datacollective.upload import upload_sample_file as upload_sample_file

__version__: str
