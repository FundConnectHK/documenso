import type { Prisma, RateLimit } from '@prisma/client';

import { prisma } from '@documenso/prisma';

import {
  SIGNING_EMAIL_COOLDOWN_SECONDS,
  SIGNING_EMAIL_TTL_MS,
} from '../../../constants/signing-email-otp';
import { AppError, AppErrorCode } from '../../../errors/app-error';
import { withLockedSigningSession } from '../../document/with-locked-signing-session';
import { assertRateLimit } from '../../rate-limit/rate-limit-middleware';
import { enforceSigningEmailLimit, signingEmailRateLimit } from '../../rate-limit/rate-limits';
import { SIGNING_EMAIL_CHALLENGE_ACTION, SIGNING_EMAIL_MAX_FAILURES } from './constants';
import {
  type SigningEmailRecipient,
  generateTwoFactorCredentialsFromEmail,
} from './generate-2fa-credentials-from-email';
import { generateTwoFactorTokenFromEmail } from './generate-2fa-token-from-email';

const PENDING_DELIVERY = 'document.signing-email-pending';

// A reservation deduplicates concurrent requests but cannot authorize signing.
// Only challenges accepted by the mail provider count towards verification attempts.
export const withSigningEmailChallenge = async <T>(
  recipient: SigningEmailRecipient,
  execute: (state: {
    tx: Prisma.TransactionClient;
    key: string;
    secret: Uint8Array;
    latest: RateLimit | undefined;
    active: RateLimit[];
    now: Date;
  }) => Promise<T>,
) =>
  withLockedSigningSession(
    { envelopeId: recipient.envelopeId, recipientId: recipient.id, token: recipient.token },
    async (tx, current) => {
      if (current.recipient.email !== recipient.email || current.recipient.documentDeletedAt) {
        throw new AppError(AppErrorCode.INVALID_REQUEST, {
          message: 'This signing invitation is no longer available',
        });
      }

      const { key, secret } = generateTwoFactorCredentialsFromEmail(recipient);
      const now = new Date();
      const batches = await tx.rateLimit.findMany({
        where: {
          key,
          action: { in: [SIGNING_EMAIL_CHALLENGE_ACTION, PENDING_DELIVERY] },
          bucket: { gt: new Date(now.getTime() - SIGNING_EMAIL_TTL_MS) },
        },
        orderBy: { bucket: 'desc' },
      });

      const active = batches.filter(({ action }) => action === SIGNING_EMAIL_CHALLENGE_ACTION);
      return execute({ tx, key, secret, latest: batches[0], active, now });
    },
  );

export const issueSigningEmailChallenge = async ({
  recipient,
  ip,
  deliver,
}: {
  recipient: SigningEmailRecipient;
  ip: string;
  deliver: (code: string) => Promise<void>;
}) => {
  const reservation = await withSigningEmailChallenge(
    recipient,
    async ({ tx, key, secret, latest, now }) => {
      if (
        latest &&
        now.getTime() - latest.bucket.getTime() < SIGNING_EMAIL_COOLDOWN_SECONDS * 1000
      ) {
        if (latest.action === PENDING_DELIVERY || latest.count >= SIGNING_EMAIL_MAX_FAILURES) {
          throw new AppError(AppErrorCode.TOO_MANY_REQUESTS, {
            message: 'Please wait before requesting a new verification code.',
          });
        }

        // A double click or a reopened dialog must not send another email or reset the counter.
        return {
          expiresAt: new Date(latest.bucket.getTime() + SIGNING_EMAIL_TTL_MS),
          sent: false as const,
        };
      }

      const challenge = { key, action: PENDING_DELIVERY, bucket: now };
      await tx.rateLimit.create({ data: { ...challenge, count: 0 } });

      return {
        expiresAt: new Date(now.getTime() + SIGNING_EMAIL_TTL_MS),
        sent: true as const,
        challenge,
        code: await generateTwoFactorTokenFromEmail(secret, now),
      };
    },
  );

  const { expiresAt, sent } = reservation;
  if (!reservation.sent) {
    return { expiresAt, sent };
  }

  // Never hold the document lock while accessing the mail provider.
  try {
    const budget = await signingEmailRateLimit.check({
      ip,
      identifier: recipient.email.trim().toLowerCase(),
    });

    if (enforceSigningEmailLimit) {
      assertRateLimit(budget);
    }

    await deliver(reservation.code);

    // Recheck the session after delivery. A slow response must never supersede a newer code.
    await withSigningEmailChallenge(recipient, async ({ tx, latest }) => {
      if (
        latest?.action !== PENDING_DELIVERY ||
        latest.bucket.getTime() !== reservation.challenge.bucket.getTime()
      ) {
        throw new AppError(AppErrorCode.INVALID_REQUEST, {
          message: 'The verification code expired or was replaced.',
        });
      }

      await tx.rateLimit.update({
        where: { key_action_bucket: reservation.challenge },
        data: { action: SIGNING_EMAIL_CHALLENGE_ACTION },
      });
    });
  } catch (error) {
    // Only release our own reservation. A later resend or an earlier valid code must survive.
    await prisma.rateLimit.deleteMany({ where: reservation.challenge });
    throw error;
  }

  return { expiresAt, sent };
};
