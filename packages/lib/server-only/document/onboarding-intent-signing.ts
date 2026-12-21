import { type Recipient, RecipientRole, SigningStatus } from '@prisma/client';

import { prisma } from '@documenso/prisma';

import { ONBOARDING_INTENT_DRAFT_EXTERNAL_ID_PATTERN } from '../../constants/onboarding';
import { AppError, AppErrorCode } from '../../errors/app-error';
import { DOCUMENT_AUDIT_LOG_TYPE } from '../../types/document-audit-logs';

export const assertSigningEnabled = (externalId: string | null | undefined) => {
  if (ONBOARDING_INTENT_DRAFT_EXTERNAL_ID_PATTERN.test(externalId ?? '')) {
    throw new AppError(AppErrorCode.INVALID_REQUEST, {
      message: 'Signing is no longer available for this onboarding letter of intent.',
    });
  }
};

export const hasOnboardingIntentSigningProof = async (document: {
  envelopeId: string;
  externalId: string | null;
  recipients: Pick<Recipient, 'id' | 'email' | 'role' | 'signingStatus'>[];
}) => {
  const version = document.externalId?.match(ONBOARDING_INTENT_DRAFT_EXTERNAL_ID_PATTERN)?.[1];
  if (!version || document.recipients.length !== 1) {
    return false;
  }

  const [recipient] = document.recipients;
  if (recipient.role !== RecipientRole.SIGNER || recipient.signingStatus !== SigningStatus.SIGNED) {
    return false;
  }

  const verification = await prisma.documentAuditLog.findFirst({
    where: {
      envelopeId: document.envelopeId,
      type:
        version === '1'
          ? DOCUMENT_AUDIT_LOG_TYPE.DOCUMENT_ACCESS_AUTH_2FA_VALIDATED
          : DOCUMENT_AUDIT_LOG_TYPE.DOCUMENT_RECIPIENT_COMPLETED,
      AND: [
        { data: { path: ['recipientId'], equals: recipient.id } },
        { data: { path: ['recipientEmail'], equals: recipient.email } },
        ...(version === '1'
          ? [
              { data: { path: ['verificationMethod'], equals: 'email' } },
              { data: { path: ['signatureVerified'], equals: true } },
            ]
          : [{ data: { path: ['intentSigningMode'], equals: 'email_link' } }]),
      ],
    },
    select: { id: true },
  });

  return verification !== null;
};
