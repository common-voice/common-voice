"""Type stubs for datacollective.models (v0.8.1)."""

from enum import Enum
from typing import Any

class Task(str, Enum):
    NA = "N/A"
    NLP = "NLP"
    ASR = "ASR"
    LID = "LID"
    TTS = "TTS"
    MT = "MT"
    LM = "LM"
    LLM = "LLM"
    NLU = "NLU"
    NLG = "NLG"
    CALL = "CALL"
    RAG = "RAG"
    CV = "CV"
    ML = "ML"
    OTH = "OTH"

class License(str, Enum):
    APACHE_2_0 = "Apache-2.0"
    BSD_3_CLAUSE = "BSD-3-Clause"
    CC_BY_4_0 = "CC-BY-4.0"
    CC_BY_ND_4_0 = "CC-BY-ND-4.0"
    CC_BY_NC_4_0 = "CC-BY-NC-4.0"
    CC_BY_NC_SA_4_0 = "CC-BY-NC-SA-4.0"
    CC_BY_SA_4_0 = "CC-BY-SA-4.0"
    CC_SA_1_0 = "CC-SA-1.0"
    CC0_1_0 = "CC0-1.0"
    EUPL_1_2 = "EUPL-1.2"
    AGPL_3_0 = "AGPL-3.0"
    GFDL_1_3 = "GFDL-1.3"
    GPL_3_0 = "GPL-3.0"
    LGPLLR = "LGPLLR"
    MDC_DLA_1_0 = "MDC-DLA-1.0"
    MIT = "MIT"
    MPL_2_0 = "MPL-2.0"
    NLOD_2_0 = "NLOD-2.0"
    NOODL_1_0 = "NOODL-1.0"
    ODC_BY_1_0 = "ODC-By-1.0"
    ODBL_1_0 = "ODbL-1.0"
    OGL_CANADA_2_0 = "OGL-Canada-2.0"
    OGL_UK_3_0 = "OGL-UK-3.0"
    OPUBL_1_0 = "OPUBL-1.0"
    OGDL_TAIWAN_1_0 = "OGDL-Taiwan-1.0"
    UNLICENSE = "Unlicense"

class Visibility(str, Enum):
    PUBLIC = "public"
    PRIVATE = "private"
    RESTRICTED = "restricted"

class CommercialAvailability(str, Enum):
    YES = "yes"
    CONDITIONAL = "conditional"
    NO = "no"

class CommercialAvailabilityCondition(str, Enum):
    ATTRIBUTION = "attribution"
    NO_DERIVATIVES = "no_derivatives"
    SHARE_ALIKE = "share_alike"
    USE_RESTRICTIONS = "use_restrictions"
    WEAK_COPYLEFT = "weak_copyleft"
    CUSTOM_TERMS_AND_CONDITIONS = "custom_terms_and_conditions"

class ComplianceAnswer(str, Enum):
    YES = "yes"
    NO = "no"
    NOT_APPLICABLE = "not_applicable"
    UNSPECIFIED = "unspecified"

class _Model:
    """Stand-in for pydantic.BaseModel: only the methods we call."""

    def model_dump(self, **kwargs: Any) -> dict[str, Any]: ...

class ComplianceAttributes(_Model):
    commercialAvailability: CommercialAvailability | None
    commercialAvailabilityConditions: list[CommercialAvailabilityCondition] | None
    contributorConsent: ComplianceAnswer | None
    fairContributorCompensation: ComplianceAnswer | None

# extra="forbid"; strings are trimmed and "" is rejected (ValueError at construction).
class NonEmptyStrModel(_Model): ...

class UploadPart(_Model):
    partNumber: int
    etag: str
    def __init__(self, *, partNumber: int, etag: str) -> None: ...

class DatasetSubmission(NonEmptyStrModel):
    name: str | None
    shortDescription: str | None
    longDescription: str | None
    locale: str | None
    task: Task | None
    format: str | None
    licenseAbbreviation: License | str | None
    license: str | None
    isPaid: bool | None
    basePriceCents: int | None
    visibility: Visibility | None
    licenseUrl: str | None
    other: str | None
    restrictions: str | None
    forbiddenUsage: str | None
    additionalConditions: str | None
    pointOfContactFullName: str | None
    pointOfContactEmail: str | None
    fundedByFullName: str | None
    fundedByEmail: str | None
    legalContactFullName: str | None
    legalContactEmail: str | None
    intendedUsage: str | None
    ethicalReviewProcess: str | None
    showContactInfo: bool | None
    showComplianceAttributes: bool | None
    complianceAttributes: ComplianceAttributes | None
    createdByFullName: str | None
    createdByEmail: str | None
    exclusivityOptOut: bool | None
    agreeToSubmit: bool | None
    autoApproveAccessRequests: bool | None
    id: str | None
    slug: str | None
    createdAt: str | None
    organizationId: str | None
    createdBy: str | None
    status: str | None
    fileUploadId: str | None
    sampleFileReferenceId: str | None
    submittedAt: str | None
    updatedAt: str | None
    @property
    def currency(self) -> str | None: ...
    def __init__(
        self,
        *,
        name: str | None = ...,
        shortDescription: str | None = ...,
        longDescription: str | None = ...,
        locale: str | None = ...,
        task: Task | None = ...,
        format: str | None = ...,
        licenseAbbreviation: License | str | None = ...,
        license: str | None = ...,
        isPaid: bool | None = ...,
        basePriceCents: int | None = ...,
        visibility: Visibility | None = ...,
        licenseUrl: str | None = ...,
        other: str | None = ...,
        restrictions: str | None = ...,
        forbiddenUsage: str | None = ...,
        additionalConditions: str | None = ...,
        pointOfContactFullName: str | None = ...,
        pointOfContactEmail: str | None = ...,
        fundedByFullName: str | None = ...,
        fundedByEmail: str | None = ...,
        legalContactFullName: str | None = ...,
        legalContactEmail: str | None = ...,
        intendedUsage: str | None = ...,
        ethicalReviewProcess: str | None = ...,
        showContactInfo: bool | None = ...,
        showComplianceAttributes: bool | None = ...,
        complianceAttributes: ComplianceAttributes | None = ...,
        createdByFullName: str | None = ...,
        createdByEmail: str | None = ...,
        exclusivityOptOut: bool | None = ...,
        agreeToSubmit: bool | None = ...,
        autoApproveAccessRequests: bool | None = ...,
        id: str | None = ...,
        slug: str | None = ...,
        createdAt: str | None = ...,
        organizationId: str | None = ...,
        createdBy: str | None = ...,
        status: str | None = ...,
        fileUploadId: str | None = ...,
        sampleFileReferenceId: str | None = ...,
        submittedAt: str | None = ...,
        updatedAt: str | None = ...,
    ) -> None: ...

class DatasetOrganization(_Model):
    name: str | None
    slug: str | None

class DatasetPricing(_Model):
    isPaid: bool | None
    basePriceCents: int | None
    currency: str | None
    platformFeeRate: str | None
    platformFeeCents: int | None
    totalPriceCents: int | None

# Read model, extra="allow". Dict-style access is kept for keys the API returned.
class DatasetDetails(_Model):
    id: str
    name: str | None
    locale: str | None
    task: str | None
    filename: str | None
    checksum: str | None
    sizeBytes: int | float | None
    organization: DatasetOrganization | None
    pricing: DatasetPricing | None
    datasetUrl: str | None
    submissionId: str | None  # only for the caller's own datasets, with the API key sent
    def __contains__(self, key: object) -> bool: ...
    def __getitem__(self, key: str) -> Any: ...
    def get(self, key: str, default: Any = ...) -> Any: ...
