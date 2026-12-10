import { DocumentStatus, type Envelope, EnvelopeType, type Recipient } from '@prisma/client';

import { DocumentAccessAuth } from '../../types/document-auth';
import { extractDocumentAuthMethods } from '../../utils/document-auth';

type SignedPdfEnvelope = Pick<
  Envelope,
  'type' | 'status' | 'deletedAt' | 'signingRevokedAt' | 'authOptions'
>;

type SignedPdfRecipient = Pick<Recipient, 'documentDeletedAt' | 'authOptions'>;

export const requiresRecipientPdfVerification = (
  envelope: Pick<Envelope, 'authOptions'>,
  recipient: Pick<Recipient, 'authOptions'>,
) => {
  const { derivedRecipientAccessAuth } = extractDocumentAuthMethods({
    documentAuth: envelope.authOptions,
    recipientAuth: recipient.authOptions,
  });

  return derivedRecipientAccessAuth.includes(DocumentAccessAuth.TWO_FACTOR_AUTH);
};

export const getRecipientSignedPdfAccessState = (
  envelope: SignedPdfEnvelope,
  recipient: SignedPdfRecipient,
) => {
  if (
    envelope.type !== EnvelopeType.DOCUMENT ||
    envelope.status !== DocumentStatus.COMPLETED ||
    envelope.deletedAt ||
    envelope.signingRevokedAt ||
    recipient.documentDeletedAt
  ) {
    return 'unavailable' as const;
  }

  // The signing form sends its verification code with the completion request.
  // There is no document-scoped verification session for subsequent file requests.
  if (requiresRecipientPdfVerification(envelope, recipient)) {
    return 'email_attachment' as const;
  }

  return 'downloadable' as const;
};
