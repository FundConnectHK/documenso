import { hmac } from '@noble/hashes/hmac';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import type { Recipient } from '@prisma/client';

import { DOCUMENSO_ENCRYPTION_KEY } from '../../../constants/crypto';

export type SigningEmailRecipient = Pick<Recipient, 'envelopeId' | 'email' | 'id' | 'token'>;

export const generateTwoFactorCredentialsFromEmail = ({
  envelopeId,
  email,
  id,
  token,
}: SigningEmailRecipient) => {
  if (!DOCUMENSO_ENCRYPTION_KEY) {
    throw new Error('Missing DOCUMENSO_ENCRYPTION_KEY');
  }

  const identity = JSON.stringify([envelopeId, id, token, email]);

  // The database identifier must not reveal the signing link or the key used to generate codes.
  return {
    key: bytesToHex(hmac(sha256, DOCUMENSO_ENCRYPTION_KEY, `signing-email-id:${identity}`)),
    secret: hmac(sha256, DOCUMENSO_ENCRYPTION_KEY, `signing-email-code:${identity}`),
  };
};
