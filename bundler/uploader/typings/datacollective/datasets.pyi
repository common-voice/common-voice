"""Type stubs for datacollective.datasets (v0.8.1)."""

from datacollective.models import DatasetDetails

# Sends no API key since 0.8.1: `submissionId` is then absent (owner-only field).
def get_dataset_details(dataset_id: str) -> DatasetDetails: ...
