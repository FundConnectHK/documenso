import { z } from 'zod';

import { ONBOARDING_INTENT_DRAFT_EXTERNAL_ID_PATTERN } from '@documenso/lib/constants/onboarding';

export const ZRetryOnboardingIntentSealRequestSchema = z.object({
  documentId: z.number().int().positive(),
  externalId: z.string().regex(ONBOARDING_INTENT_DRAFT_EXTERNAL_ID_PATTERN),
});

export const ZRetryOnboardingIntentSealResponseSchema = z.object({
  status: z.enum(['queued', 'already_sealed']),
});
