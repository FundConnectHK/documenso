import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { verifyLoginFactor } from './login-factor';
import { createRateLimit, rateLimitKey } from './rate-limit';
import { loginRateLimit } from './rate-limits';

const mocks = vi.hoisted(() => ({
  upsert: vi.fn(),
  findUnique: vi.fn(),
  update: vi.fn(),
  transaction: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('@documenso/prisma', () => ({
  prisma: {
    rateLimit: { upsert: mocks.upsert, findUnique: mocks.findUnique },
    $transaction: mocks.transaction,
  },
}));
vi.mock('../../utils/logger', () => ({ logger: { warn: mocks.warn, error: mocks.error } }));

const email = 'test@example.org';
const ip = '192.0.2.8';
const attempt = async (factor: 'password' | 'mfa', valid: boolean, account = email) =>
  verifyLoginFactor({ email: account, factor, verify: vi.fn().mockResolvedValue(valid) });

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-01T00:14:55Z'));
  vi.stubEnv('NEXTAUTH_SECRET', 'test-only');
  vi.stubEnv('DANGEROUS_BYPASS_RATE_LIMITS', 'false');
  const rows = new Map<string, { count: number; createdAt: Date }>();
  mocks.findUnique.mockImplementation(({ where }) => rows.get(where.key_action_bucket.key));
  mocks.upsert.mockImplementation(({ create, update }) => {
    const previous = rows.get(create.key);
    const row = previous
      ? { ...previous, count: previous.count + update.count.increment }
      : { count: create.count, createdAt: new Date() };
    rows.set(create.key, row);
    return row;
  });
  mocks.update.mockImplementation(({ where, data }) => rows.set(where.key_action_bucket.key, data));
  let queue = Promise.resolve();
  mocks.transaction.mockImplementation(async (run) => {
    queue = queue.then(() => run({ rateLimit: { upsert: mocks.upsert, update: mocks.update } }));
    return queue;
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('login factor protection', () => {
  it.each([
    ['password', 60_000],
    ['mfa', 900_000],
  ] as const)('blocks %s from the fifth failure across fixed windows', async (factor, duration) => {
    for (let index = 0; index < 5; index++) {
      expect(await attempt(factor, false)).toEqual({ valid: false });
      vi.advanceTimersByTime(1_000);
    }

    const verify = vi.fn().mockResolvedValue(true);
    const blocked = await verifyLoginFactor({ email: email.toUpperCase(), factor, verify });
    expect(blocked.limit?.reset.getTime()).toBe(Date.now() + duration - 1_000);
    expect(verify).not.toHaveBeenCalled();
    expect((await attempt(factor, true, 'other@example.org')).valid).toBe(true);
    vi.advanceTimersByTime(duration - 1_001);
    expect((await attempt(factor, true)).limit?.isLimited).toBe(true);
    vi.advanceTimersByTime(1);
    expect(await attempt(factor, true)).toEqual({ valid: true });
  });

  it('resets a successful factor without clearing failures for the other factor', async () => {
    for (let i = 0; i < 4; i++) {
      await attempt('password', false);
      await attempt('mfa', false);
    }
    expect((await attempt('password', true)).valid).toBe(true);
    await attempt('password', false);
    await attempt('mfa', false);
    expect((await attempt('password', true)).valid).toBe(true);
    expect((await attempt('mfa', true)).limit?.isLimited).toBe(true);
  });

  it('expires stale failures and rechecks the cooldown after concurrent verification', async () => {
    await attempt('password', false);
    vi.advanceTimersByTime(15 * 60_000);
    const attempts = await Promise.all(
      Array.from({ length: 8 }, async () => attempt('password', false)),
    );
    expect(attempts.filter((result) => result.limit?.isLimited)).toHaveLength(3);
  });

  it('denies sign-in on counter or verifier errors and never logs the exception', async () => {
    mocks.transaction.mockRejectedValueOnce(new Error('private db message'));
    await expect(attempt('password', true)).rejects.toMatchObject({ statusCode: 503 });
    await expect(
      verifyLoginFactor({
        email,
        factor: 'mfa',
        verify: vi.fn().mockRejectedValue(new Error('private MFA message')),
      }),
    ).rejects.toMatchObject({ statusCode: 503 });
    expect(JSON.stringify(mocks.error.mock.calls)).not.toContain('private');
  });
});

describe('shared rate limits', () => {
  it('keeps independent per-email and IP limits, even with the bypass flag in production', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('GITHUB_ACTIONS', 'false');
    vi.stubEnv('DANGEROUS_BYPASS_RATE_LIMITS', 'true');
    for (let i = 0; i < 10; i++) {
      expect((await loginRateLimit.check({ ip, identifier: email })).isLimited).toBe(false);
    }
    expect((await loginRateLimit.check({ ip, identifier: email })).isLimited).toBe(true);
    for (let i = 11; i < 50; i++) {
      expect((await loginRateLimit.check({ ip, identifier: String(i) })).isLimited).toBe(false);
    }
    expect((await loginRateLimit.check({ ip, identifier: 'another' })).isLimited).toBe(true);
  });

  it('keeps token, address and IP out of stored and logged keys', async () => {
    const token = 'test-only-signing-token';
    const limit = createRateLimit({ action: 'test', max: 1, globalMax: 2, window: '1m' });
    for (let i = 0; i < 3; i++) {
      await limit.check({ ip, identifier: token });
    }
    await attempt('mfa', false);
    expect(mocks.warn).toHaveBeenCalledTimes(2);
    const persisted = JSON.stringify([
      mocks.upsert.mock.calls,
      mocks.findUnique.mock.calls,
      mocks.warn.mock.calls,
    ]);
    for (const value of [ip, email, token]) {
      expect(persisted).not.toContain(value);
    }
    expect(rateLimitKey('test', 'id', token)).not.toBe(rateLimitKey('other', 'id', token));
    expect(rateLimitKey('test', 'id', token)).not.toBe(rateLimitKey('test', 'ip', token));
  });

  it('fails closed for login when the common limiter or hashing key is unavailable', async () => {
    mocks.upsert.mockRejectedValueOnce(new Error('private limiter message'));
    expect((await loginRateLimit.check({ ip, identifier: email })).isLimited).toBe(true);
    vi.stubEnv('NEXTAUTH_SECRET', '');
    expect((await loginRateLimit.check({ ip, identifier: email })).isLimited).toBe(true);
    expect(JSON.stringify(mocks.error.mock.calls)).not.toContain('private');
  });
});
