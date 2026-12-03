import { type Envelope, type Recipient, RecipientRole, SigningStatus } from '@prisma/client';

import { prisma } from '@documenso/prisma';

import { ONBOARDING_INTENT_DRAFT_EXTERNAL_ID_PATTERN } from '../../constants/onboarding';
import { AppError, AppErrorCode } from '../../errors/app-error';
import { DOCUMENT_AUDIT_LOG_TYPE } from '../../types/document-audit-logs';
import { DocumentAuth } from '../../types/document-auth';
import { extractDocumentAuthMethods } from '../../utils/document-auth';
import { isRecipientEmailValidForSending } from '../../utils/recipients';

export const getOnboardingIntentSigningMode = (externalId: string | null | undefined) => {
  const version = externalId?.match(ONBOARDING_INTENT_DRAFT_EXTERNAL_ID_PATTERN)?.[1];
  if (version === '1') {
    return 'email_otp';
  }
  if (version === '2') {
    return 'email_link';
  }
  return null;
};

export const assertOnboardingIntentFieldsRequireCompletion = (
  envelope: Pick<Envelope, 'externalId'>,
) => {
  if (ONBOARDING_INTENT_DRAFT_EXTERNAL_ID_PATTERN.test(envelope.externalId ?? '')) {
    throw new AppError(AppErrorCode.UNAUTHORIZED, {
      message: 'Onboarding intent agreement fields can only be signed during verified completion',
    });
  }
};

export const hasOnboardingIntentSigningAccess = (
  envelope: Pick<Envelope, 'externalId' | 'authOptions'>,
  recipient: Pick<Recipient, 'authOptions' | 'email' | 'role'>,
) => {
  const mode = getOnboardingIntentSigningMode(envelope.externalId);
  if (
    !mode ||
    recipient.role !== RecipientRole.SIGNER ||
    !isRecipientEmailValidForSending(recipient)
  ) {
    return false;
  }

  const { derivedRecipientAccessAuth, recipientActionAuthRequired } = extractDocumentAuthMethods({
    documentAuth: envelope.authOptions,
    recipientAuth: recipient.authOptions,
  });

  if (recipientActionAuthRequired) {
    return false;
  }

  return mode === 'email_link'
    ? derivedRecipientAccessAuth.length === 0
    : derivedRecipientAccessAuth.length === 1 &&
        derivedRecipientAccessAuth[0] === DocumentAuth.TWO_FACTOR_AUTH;
};

export const hasOnboardingIntentSigningProof = async (document: {
  envelopeId: string;
  externalId: string | null;
  recipients: Pick<Recipient, 'id' | 'email' | 'role' | 'signingStatus'>[];
}) => {
  const mode = getOnboardingIntentSigningMode(document.externalId);
  if (!mode || document.recipients.length !== 1) {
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
        mode === 'email_otp'
          ? DOCUMENT_AUDIT_LOG_TYPE.DOCUMENT_ACCESS_AUTH_2FA_VALIDATED
          : DOCUMENT_AUDIT_LOG_TYPE.DOCUMENT_RECIPIENT_COMPLETED,
      AND: [
        { data: { path: ['recipientId'], equals: recipient.id } },
        { data: { path: ['recipientEmail'], equals: recipient.email } },
        ...(mode === 'email_otp'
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
