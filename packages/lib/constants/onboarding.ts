const PERSONAL_ONBOARDING_DRAFT_EXTERNAL_ID_PATTERN =
  /^service-core-tianlong-individual-v2-\d+-[0-9a-f]{64}$/;

export const ONBOARDING_INTENT_DRAFT_EXTERNAL_ID_PATTERN =
  /^service-core-team-onboarding-intent-v([12])-[1-9]\d{0,19}$/;

export const FORMAL_ONBOARDING_DRAFT_EXTERNAL_ID_PATTERN =
  /^service-core-formal-onboarding-v1-(personal|generic)-[0-9]+-[0-9a-f]{64}$/;

export const PERSONAL_ONBOARDING_EFFECTIVE_DATE_LABEL = '協議生效日期';

export const ONBOARDING_DRAFT_EXTERNAL_ID_PATTERN = new RegExp(
  [
    PERSONAL_ONBOARDING_DRAFT_EXTERNAL_ID_PATTERN,
    ONBOARDING_INTENT_DRAFT_EXTERNAL_ID_PATTERN,
    FORMAL_ONBOARDING_DRAFT_EXTERNAL_ID_PATTERN,
  ]
    .map(({ source }) => source)
    .join('|'),
);
