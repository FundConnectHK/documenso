import { ONBOARDING_DRAFT_EXTERNAL_ID_PATTERN } from '@documenso/lib/constants/onboarding';
import { AppError, AppErrorCode } from '@documenso/lib/errors/app-error';
import { updateDocumentMeta } from '@documenso/lib/server-only/document-meta/upsert-document-meta';
import { getDocumentWithDetailsById } from '@documenso/lib/server-only/document/get-document-with-details-by-id';
import { sendDocument } from '@documenso/lib/server-only/document/send-document';
import { mapEnvelopeToDocumentLite } from '@documenso/lib/utils/document';

import { authenticatedProcedure } from '../trpc';
import {
  ZDistributeDocumentRequestSchema,
  ZDistributeDocumentResponseSchema,
  distributeDocumentMeta,
} from './distribute-document.types';

export const distributeDocumentRoute = authenticatedProcedure
  .meta(distributeDocumentMeta)
  .input(ZDistributeDocumentRequestSchema)
  .output(ZDistributeDocumentResponseSchema)
  .mutation(async ({ input, ctx }) => {
    const { teamId } = ctx;
    const { documentId, meta = {} } = input;
    const inviteOnboardingSigner = ctx.req.headers.get('X-Documenso-Onboarding-Invite') === '1';
    if (inviteOnboardingSigner) {
      const document = await getDocumentWithDetailsById({
        id: { type: 'documentId', id: documentId },
        userId: ctx.user.id,
        teamId,
      });
      if (!ONBOARDING_DRAFT_EXTERNAL_ID_PATTERN.test(document.externalId ?? '')) {
        throw new AppError(AppErrorCode.INVALID_REQUEST, { message: 'Not an onboarding document' });
      }
    }

    ctx.logger.info({
      input: {
        documentId,
      },
    });

    if (Object.values(meta).length > 0) {
      await updateDocumentMeta({
        userId: ctx.user.id,
        teamId,
        id: {
          type: 'documentId',
          id: documentId,
        },
        subject: meta.subject,
        message: meta.message,
        dateFormat: meta.dateFormat,
        timezone: meta.timezone,
        redirectUrl: meta.redirectUrl,
        distributionMethod: meta.distributionMethod,
        emailSettings: meta.emailSettings ?? undefined,
        language: meta.language,
        emailId: meta.emailId,
        emailReplyTo: meta.emailReplyTo,
        requestMetadata: ctx.metadata,
      });
    }

    const envelope = await sendDocument({
      userId: ctx.user.id,
      id: {
        type: 'documentId',
        id: documentId,
      },
      teamId,
      forceOnboardingInvite: inviteOnboardingSigner,
      requestMetadata: ctx.metadata,
    });

    return mapEnvelopeToDocumentLite(envelope);
  });
