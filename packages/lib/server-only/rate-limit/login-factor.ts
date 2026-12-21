import { prisma } from '@documenso/prisma';

import { AppError } from '../../errors/app-error';
import { logger } from '../../utils/logger';
import { type RateLimitCheckResult, rateLimitKey, shouldBypassRateLimits } from './rate-limit';

const MAX_FAILURES = 5;
const FAILURE_IDLE_MS = 15 * 60_000;
const COOLDOWN_MS = { password: 60_000, mfa: 15 * 60_000 };

type LoginFactor = keyof typeof COOLDOWN_MS;
type FailureState = { count: number; createdAt: Date };
type FactorResult = { valid: boolean; limit?: RateLimitCheckResult };

const activeLimit = (state: FailureState | null, factor: LoginFactor, now: number) => {
  if (!state || state.count < MAX_FAILURES) {
    return;
  }

  const reset = new Date(state.createdAt.getTime() + COOLDOWN_MS[factor]);

  if (reset.getTime() > now) {
    return { isLimited: true, limit: MAX_FAILURES, remaining: 0, reset };
  }
};

export const verifyLoginFactor = async ({
  email,
  factor,
  verify,
}: {
  email: string;
  factor: LoginFactor;
  verify: () => Promise<boolean>;
}): Promise<FactorResult> => {
  try {
    if (shouldBypassRateLimits()) {
      return { valid: await verify() };
    }

    const action = `auth.login.failure.${factor}`;
    // One row per factor, with createdAt tracking the most recent failure across fixed windows.
    const key = rateLimitKey(action, 'id', email.trim().toLowerCase());
    const identity = { key, action, bucket: new Date(0) };
    const where = { key_action_bucket: identity };
    const previous = await prisma.rateLimit.findUnique({ where });
    const limit = activeLimit(previous, factor, Date.now());

    if (limit) {
      return { valid: false, limit };
    }

    // Keep expensive password comparisons outside the database transaction.
    const valid = await verify();

    return await prisma.$transaction(async (tx) => {
      // A non-empty update locks the row until commit. Recheck after concurrent attempts.
      const current = await tx.rateLimit.upsert({
        where,
        create: { ...identity, count: 0 },
        update: { count: { increment: 0 } },
      });
      const now = new Date();
      const locked = activeLimit(current, factor, now.getTime());

      if (locked) {
        return { valid: false, limit: locked };
      }

      const expired =
        current.count >= MAX_FAILURES ||
        now.getTime() - current.createdAt.getTime() >= FAILURE_IDLE_MS;
      const count = valid ? 0 : (expired ? 0 : current.count) + 1;

      if (!valid || current.count > 0) {
        await tx.rateLimit.update({ where, data: { count, createdAt: now } });
      }

      return { valid };
    });
  } catch {
    logger.error({ msg: 'Login factor check unavailable', factor });
    throw new AppError('LOGIN_PROTECTION_UNAVAILABLE', { statusCode: 503 });
  }
};
