import { DocumentStatus } from '@prisma/client';

import { AppError, AppErrorCode } from '@documenso/lib/errors/app-error';
import { jobs } from '@documenso/lib/jobs/client';
import { getDocumentWithDetailsById } from '@documenso/lib/server-only/document/get-document-with-details-by-id';
import { hasOnboardingIntentSigningProof } from '@documenso/lib/server-only/document/onboarding-intent-signing';
import { assertRateLimit } from '@documenso/lib/server-only/rate-limit/rate-limit-middleware';
import { retryOnboardingIntentSealRateLimit } from '@documenso/lib/server-only/rate-limit/rate-limits';

import { authenticatedProcedure } from '../trpc';
import {
  ZRetryOnboardingIntentSealRequestSchema,
  ZRetryOnboardingIntentSealResponseSchema,
} from './retry-onboarding-intent-seal.types';

export const retryOnboardingIntentSealRoute = authenticatedProcedure
  .meta({
    openapi: {
      method: 'POST',
      path: '/document/onboarding/retry-seal',
      summary: 'Retry sealing a verified onboarding intent agreement',
      tags: ['Document'],
    },
  })
  .input(ZRetryOnboardingIntentSealRequestSchema)
  .output(ZRetryOnboardingIntentSealResponseSchema)
  .mutation(async ({ ctx, input }) => {
    const { documentId, externalId } = input;
    const document = await getDocumentWithDetailsById({
      id: { type: 'documentId', id: documentId },
      userId: ctx.user.id,
      teamId: ctx.teamId,
    });

    if (document.teamId !== ctx.teamId) {
      throw new AppError(AppErrorCode.UNAUTHORIZED, { message: 'Document belongs to another team' });
    }

    if (
      document.externalId !== externalId ||
      document.deletedAt ||
      document.signingRevokedAt ||
      !(await hasOnboardingIntentSigningProof(document))
    ) {
      throw new AppError(AppErrorCode.INVALID_REQUEST, {
        message: 'Document is not an active, verified onboarding intent agreement',
      });
    }

    if (document.status === DocumentStatus.COMPLETED && document.completedAt) {
      return { status: 'already_sealed' };
    }

    if (document.status !== DocumentStatus.PENDING) {
      throw new AppError(AppErrorCode.INVALID_REQUEST, {
        message: 'Onboarding intent agreement is not waiting for sealing',
      });
    }

    assertRateLimit(
      await retryOnboardingIntentSealRateLimit.check({
        ip: ctx.metadata.requestMetadata.ipAddress ?? 'unknown',
        identifier: document.envelopeId,
      }),
    );

    await jobs.triggerJob({
      name: 'internal.seal-document',
      payload: { documentId },
    });

    return { status: 'queued' };
  });
