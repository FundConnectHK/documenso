import { timingSafeEqual } from 'node:crypto';

import { SIGNING_EMAIL_MAX_FAILURES } from './constants';
import type { SigningEmailRecipient } from './generate-2fa-credentials-from-email';
import { generateTwoFactorTokenFromEmail } from './generate-2fa-token-from-email';
import { withSigningEmailChallenge } from './signing-email-challenge';

export type ValidateTwoFactorTokenFromEmailOptions = {
  recipient: SigningEmailRecipient;
  code: string;
};

export const validateTwoFactorTokenFromEmail = async ({
  recipient,
  code,
}: ValidateTwoFactorTokenFromEmailOptions) => {
  if (!/^\d{6}$/.test(code)) {
    return false;
  }

  return withSigningEmailChallenge(recipient, async ({ tx, active, secret }) => {
    const [latest] = active;
    if (!latest || latest.count >= SIGNING_EMAIL_MAX_FAILURES) {
      return false;
    }

    for (const challenge of active) {
      const expected = await generateTwoFactorTokenFromEmail(secret, challenge.bucket);
      if (timingSafeEqual(Buffer.from(code), Buffer.from(expected))) {
        // Reject delayed older emails without charging the newly issued code.
        return challenge === latest;
      }
    }

    const { key, action, bucket } = latest;
    await tx.rateLimit.update({
      where: { key_action_bucket: { key, action, bucket } },
      data: { count: { increment: 1 } },
    });

    return false;
  });
};
