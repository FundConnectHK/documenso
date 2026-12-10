import { EnvelopeType } from '@prisma/client';
import { z } from 'zod';

import { ONBOARDING_DRAFT_EXTERNAL_ID_PATTERN } from '@documenso/lib/constants/onboarding';
import { AppError, AppErrorCode } from '@documenso/lib/errors/app-error';
import { getDocumentWithDetailsById } from '@documenso/lib/server-only/document/get-document-with-details-by-id';
import { prisma } from '@documenso/prisma';

import { authenticatedProcedure } from '../trpc';

export const getOnboardingDraftByExternalIdRoute = authenticatedProcedure
  .meta({
    openapi: {
      method: 'GET',
      path: '/document/onboarding/by-external-id',
      summary: 'Find an onboarding document by its external ID',
      tags: ['Document'],
    },
  })
  .input(z.object({ externalId: z.string().regex(ONBOARDING_DRAFT_EXTERNAL_ID_PATTERN) }))
  .output(z.object({ id: z.number().int().positive(), externalId: z.string() }))
  .query(async ({ ctx, input }) => {
    const documents = await prisma.envelope.findMany({
      where: {
        teamId: ctx.teamId,
        type: EnvelopeType.DOCUMENT,
        externalId: input.externalId,
        deletedAt: null,
      },
      select: { id: true },
      take: 2,
    });

    if (documents.length === 0) {
      throw new AppError(AppErrorCode.NOT_FOUND, { message: 'Onboarding document not found' });
    }
    if (documents.length !== 1) {
      throw new AppError(AppErrorCode.INVALID_REQUEST, {
        message: 'Multiple onboarding documents match this external ID',
        statusCode: 409,
      });
    }
    const document = await getDocumentWithDetailsById({
      userId: ctx.user.id,
      teamId: ctx.teamId,
      id: { type: 'envelopeId', id: documents[0].id },
    });
    if (document.externalId !== input.externalId) {
      throw new AppError(AppErrorCode.NOT_FOUND, { message: 'Onboarding document not found' });
    }
    return { id: document.id, externalId: input.externalId };
  });
