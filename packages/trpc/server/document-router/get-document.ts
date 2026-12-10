import { ONBOARDING_INTENT_DRAFT_EXTERNAL_ID_PATTERN } from '@documenso/lib/constants/onboarding';
import { getDocumentWithDetailsById } from '@documenso/lib/server-only/document/get-document-with-details-by-id';
import { hasOnboardingIntentSigningProof } from '@documenso/lib/server-only/document/onboarding-intent-signing';

import { authenticatedProcedure } from '../trpc';
import {
  ZGetDocumentRequestSchema,
  ZGetDocumentResponseSchema,
  getDocumentMeta,
} from './get-document.types';

export const getDocumentRoute = authenticatedProcedure
  .meta(getDocumentMeta)
  .input(ZGetDocumentRequestSchema)
  .output(ZGetDocumentResponseSchema)
  .query(async ({ input, ctx }) => {
    const { teamId, user } = ctx;
    const { documentId } = input;

    ctx.logger.info({
      input: {
        documentId,
      },
    });

    const document = await getDocumentWithDetailsById({
      userId: user.id,
      teamId,
      id: {
        type: 'documentId',
        id: documentId,
      },
    });

    return {
      ...document,
      ...(ONBOARDING_INTENT_DRAFT_EXTERNAL_ID_PATTERN.test(document.externalId ?? '') && {
        intentSigningVerified: await hasOnboardingIntentSigningProof(document),
      }),
    };
  });
