import { z } from 'zod';

import { AppError, AppErrorCode } from '../../errors/app-error';
import { logger } from '../../utils/logger';

const sendersSchema = z.record(
  z.string().regex(/^[1-9]\d*$/),
  z.array(z.number().int().positive().safe()).nonempty(),
);

const getPolicy = () => {
  const raw = process.env.NEXT_PRIVATE_SIGNING_MAIL_SENDERS?.trim();
  if (!raw && process.env.NEXT_PRIVATE_SIGNING_MAIL_MODE === undefined) {
    return null;
  }
  const mode = process.env.NEXT_PRIVATE_SIGNING_MAIL_MODE ?? 'strict';
  try {
    const senders = sendersSchema.parse(JSON.parse(raw || '{}'));
    const teams = Object.keys(senders).map(Number);
    if (
      (mode !== 'audit' && mode !== 'strict') ||
      (mode === 'strict' && teams.length === 0) ||
      !teams.every(Number.isSafeInteger)
    ) {
      throw new Error();
    }
    return { senders, teams, strict: mode === 'strict' };
  } catch {
    throw new AppError(AppErrorCode.NOT_SETUP, {
      message: 'Invalid signing mail policy configuration.',
      statusCode: 503,
    });
  }
};

export const assertSigningMail = (
  options:
    | { type: 'invitation'; teamId: number; userId: number }
    | { type: 'team'; teamId: number },
) => {
  const policy = getPolicy();
  if (!policy) {
    // Keep the system sender and templates even without a sender allowlist.
    return { strict: true };
  }
  const { senders, strict, teams } = policy;
  const approved =
    options.type === 'invitation'
      ? senders[options.teamId]?.includes(options.userId)
      : teams.includes(options.teamId);

  if (!approved) {
    logger.warn({
      msg: 'Unapproved signing mail source',
      operation: options.type,
      enforced: strict,
      teamId: options.teamId,
      userId: options.type === 'invitation' ? options.userId : undefined,
    });
    if (strict) {
      throw new AppError(AppErrorCode.UNAUTHORIZED, {
        statusCode: 403,
        message: 'This sender is not authorised for signing mail.',
      });
    }
  }

  return { strict };
};

// The owner sends the next invitation even when another team member starts signing.
export const assertSigningDistribution = ({
  teamId,
  senderId,
  handoffOwnerId,
}: {
  teamId: number;
  senderId?: number;
  handoffOwnerId?: number;
}) => {
  if (senderId !== undefined) {
    assertSigningMail({ type: 'invitation', teamId, userId: senderId });
  }
  if (handoffOwnerId !== undefined && handoffOwnerId !== senderId) {
    assertSigningMail({ type: 'invitation', teamId, userId: handoffOwnerId });
  }
};
