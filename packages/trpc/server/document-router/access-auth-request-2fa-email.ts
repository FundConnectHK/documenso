import { EnvelopeType } from '@prisma/client';
import { TRPCError } from '@trpc/server';

import { AppError, AppErrorCode } from '@documenso/lib/errors/app-error';
import { send2FATokenEmail } from '@documenso/lib/server-only/2fa/email/send-2fa-token-email';
import { assertSigningEnabled } from '@documenso/lib/server-only/document/onboarding-intent-signing';
import { assertRateLimit } from '@documenso/lib/server-only/rate-limit/rate-limit-middleware';
import { request2FAEmailRateLimit } from '@documenso/lib/server-only/rate-limit/rate-limits';
import { DocumentAuth } from '@documenso/lib/types/document-auth';
import { extractDocumentAuthMethods } from '@documenso/lib/utils/document-auth';
import { prisma } from '@documenso/prisma';

import { procedure } from '../trpc';
import {
  ZAccessAuthRequest2FAEmailRequestSchema,
  ZAccessAuthRequest2FAEmailResponseSchema,
} from './access-auth-request-2fa-email.types';

export const accessAuthRequest2FAEmailRoute = procedure
  .input(ZAccessAuthRequest2FAEmailRequestSchema)
  .output(ZAccessAuthRequest2FAEmailResponseSchema)
  .mutation(async ({ input, ctx }) => {
    try {
      const { token } = input;
      const ip = ctx.metadata.requestMetadata.ipAddress ?? 'unknown';

      const rateLimitResult = await request2FAEmailRateLimit.check({
        ip,
        identifier: token,
      });

      assertRateLimit(rateLimitResult);

      // Get document and recipient by token
      const envelope = await prisma.envelope.findFirst({
        where: {
          type: EnvelopeType.DOCUMENT,
          recipients: {
            some: {
              token,
            },
          },
        },
        include: {
          recipients: {
            where: {
              token,
            },
          },
        },
      });

      if (!envelope) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Document not found',
        });
      }

      assertSigningEnabled(envelope.externalId);

      const [recipient] = envelope.recipients;
      const { derivedRecipientAccessAuth } = extractDocumentAuthMethods({
        documentAuth: envelope.authOptions,
        recipientAuth: recipient.authOptions,
      });

      if (!derivedRecipientAccessAuth.includes(DocumentAuth.TWO_FACTOR_AUTH)) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: '2FA is not required for this document',
        });
      }

      const expiresAt = await send2FATokenEmail({
        token,
        envelopeId: envelope.id,
        ip,
      });

      return {
        success: true,
        expiresAt,
      };
    } catch (error) {
      if (
        error instanceof TRPCError ||
        (error instanceof AppError &&
          (error.code === AppErrorCode.TOO_MANY_REQUESTS ||
            error.code === AppErrorCode.INVALID_REQUEST))
      ) {
        throw error;
      }

      ctx.logger.error({ msg: 'Failed to request a signing email code' });
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to send 2FA email',
      });
    }
  });
