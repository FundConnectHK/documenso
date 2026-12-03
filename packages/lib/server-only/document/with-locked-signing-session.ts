import {
  DocumentStatus,
  type Envelope,
  Prisma,
  type Recipient,
  RecipientRole,
  SigningStatus,
} from '@prisma/client';

import { prisma } from '@documenso/prisma';

import { FORMAL_ONBOARDING_DRAFT_EXTERNAL_ID_PATTERN } from '../../constants/onboarding';
import { AppError, AppErrorCode } from '../../errors/app-error';
import { assertRecipientNotExpired } from '../../utils/recipients';
import { assertDocumentSigningNotRevoked } from './document-signing-state';

// Token validation before a transaction is insufficient: revocation may commit
// while that request waits for a lock. Re-read signing state under the same
// envelope/recipient locks used by revocation and strict unsigned deletion.
export const withLockedSigningSession = async <T>(
  {
    envelopeId,
    recipientId,
    token,
    fieldRecipientId,
  }: { envelopeId: string; recipientId: number; token: string; fieldRecipientId?: number },
  execute: (
    tx: Prisma.TransactionClient,
    state: { envelope: Envelope; recipient: Recipient },
  ) => Promise<T>,
): Promise<T> =>
  prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Envelope" WHERE "id" = ${envelopeId} FOR UPDATE`;
      const recipientIds = [...new Set([recipientId, fieldRecipientId ?? recipientId])];
      await tx.$queryRaw`SELECT "id" FROM "Recipient" WHERE "envelopeId" = ${envelopeId} AND "id" IN (${Prisma.join(recipientIds)}) ORDER BY "id" FOR UPDATE`;

      const envelope = await tx.envelope.findUnique({ where: { id: envelopeId } });
      const recipients = await tx.recipient.findMany({
        where: { envelopeId, id: { in: recipientIds } },
      });
      const recipient = recipients.find((recipient) => recipient.id === recipientId);

      if (
        !envelope ||
        envelope.deletedAt ||
        envelope.status !== DocumentStatus.PENDING ||
        recipients.length !== recipientIds.length ||
        !recipient ||
        recipient.token !== token
      ) {
        throw new AppError(AppErrorCode.INVALID_REQUEST, {
          message: 'Document signing session is no longer available',
        });
      }

      assertDocumentSigningNotRevoked(envelope);

      for (const recipient of recipients) {
        assertRecipientNotExpired(recipient);

        if (recipient.signingStatus !== SigningStatus.NOT_SIGNED) {
          throw new AppError(AppErrorCode.INVALID_REQUEST, {
            message: 'Recipient has already completed signing',
          });
        }
      }

      if (FORMAL_ONBOARDING_DRAFT_EXTERNAL_ID_PATTERN.test(envelope.externalId ?? '')) {
        const order = recipient.signingOrder;
        const signerCanEdit =
          !recipient.documentDeletedAt &&
          recipient.role === RecipientRole.SIGNER &&
          (fieldRecipientId === undefined || fieldRecipientId === recipientId);
        const partyBHasSigned =
          order === 2 &&
          (await tx.recipient.count({
            where: {
              envelopeId,
              signingOrder: 1,
              role: RecipientRole.SIGNER,
              signingStatus: SigningStatus.SIGNED,
            },
          })) === 1;

        if (!signerCanEdit || (order !== 1 && !partyBHasSigned)) {
          throw new AppError(AppErrorCode.INVALID_REQUEST, {
            message: 'The formal onboarding recipient is not the active signer',
          });
        }
      }

      return execute(tx, { envelope, recipient });
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 15000 },
  );
