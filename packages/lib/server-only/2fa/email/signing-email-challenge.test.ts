import type { RateLimit } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { isRecipientAuthorized } from '../../document/is-recipient-authorized';
import { request2FAEmailRateLimit } from '../../rate-limit/rate-limits';
import { issueSigningEmailChallenge } from './signing-email-challenge';
import { validateTwoFactorTokenFromEmail } from './validate-2fa-token-from-email';

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  remove: vi.fn(),
  upsert: vi.fn(),
  warning: vi.fn(),
  error: vi.fn(),
}));

vi.mock('@documenso/prisma', () => ({
  prisma: {
    $transaction: mocks.transaction,
    rateLimit: { deleteMany: mocks.remove, upsert: mocks.upsert },
  },
}));
vi.mock('../../../constants/crypto', () => ({ DOCUMENSO_ENCRYPTION_KEY: 'local-test-key' }));
vi.mock('../../../utils/logger', () => ({ logger: { warn: mocks.warning, error: mocks.error } }));

const first = {
  id: 1,
  token: 'local-first-signing-link',
  envelopeId: 'envelope_1',
  email: 'Signer@example.test',
  signingStatus: 'NOT_SIGNED',
  authOptions: { accessAuth: [], actionAuth: [] },
};
const second = { ...first, id: 2, token: 'local-second-signing-link' };
const ip = '192.0.2.9';
const deliver = vi.fn<(value: string) => Promise<void>>();
const issue = async (recipient = first) => issueSigningEmailChallenge({ recipient, ip, deliver });
const verify = async (code: string, recipient = first) =>
  validateTwoFactorTokenFromEmail({ recipient, code });
const wrong = (code: string) => (code === '000000' ? '111111' : '000000');
const startPendingDelivery = async () => {
  const started = Promise.withResolvers<string>();
  const provider = Promise.withResolvers<void>();
  deliver.mockImplementationOnce(async (code) => {
    started.resolve(code);
    return provider.promise;
  });

  const request = issue();
  return { request, provider, code: await started.promise };
};

const rows: RateLimit[] = [];
const findRow = ({ key, action, bucket }: Pick<RateLimit, 'key' | 'action' | 'bucket'>) =>
  rows.findIndex(
    (row) => row.key === key && row.action === action && row.bucket.getTime() === bucket.getTime(),
  );

const tx = {
  $queryRaw: vi.fn(),
  envelope: { findUnique: vi.fn() },
  recipient: { findMany: vi.fn() },
  rateLimit: {
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
  },
};

describe('signing email codes', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T12:00:59.999Z'));
    vi.stubEnv('NEXTAUTH_SECRET', 'local-rate-limit-key');
    vi.stubEnv('DANGEROUS_BYPASS_RATE_LIMITS', 'false');
    rows.length = 0;
    const counters = new Map<string, number>();
    mocks.upsert.mockImplementation(({ create }) => {
      const index = JSON.stringify(create);
      const count = (counters.get(index) ?? 0) + 1;
      counters.set(index, count);
      return { count };
    });
    mocks.remove.mockImplementation(({ where }) => {
      const index = findRow(where);
      if (index >= 0) {
        rows.splice(index, 1);
      }
    });
    // Model the database's exclusive signing-session lock without a database connection.
    let tail: Promise<unknown> = Promise.resolve();
    mocks.transaction.mockImplementation(async (fn: (client: typeof tx) => Promise<unknown>) => {
      const job = tail.then(async () => fn(tx));
      tail = job.catch(() => undefined);
      return job;
    });
    tx.envelope.findUnique.mockResolvedValue({ id: first.envelopeId, status: 'PENDING' });
    tx.recipient.findMany.mockImplementation(({ where }) =>
      [first, second].filter(({ id }) => where.id.in.includes(id)),
    );
    tx.rateLimit.findMany.mockImplementation(({ where }) =>
      rows
        .filter(
          (row) =>
            row.key === where.key &&
            where.action.in.includes(row.action) &&
            row.bucket > where.bucket.gt,
        )
        .sort((a, b) => b.bucket.getTime() - a.bucket.getTime()),
    );
    tx.rateLimit.create.mockImplementation(({ data }) =>
      rows.push({ ...data, createdAt: new Date() }),
    );
    tx.rateLimit.update.mockImplementation(({ where, data }) => {
      const row = rows[findRow(where.key_action_bucket)];
      if (data.action) {
        row.action = data.action;
      } else {
        row.count += data.count.increment;
      }
    });
    deliver.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('only accepts a delivered batch and expires exactly five minutes after issuance', async () => {
    await expect(verify('123456')).resolves.toBe(false);
    const { expiresAt } = await issue();
    const code = deliver.mock.calls[0][0];
    expect(code).toMatch(/^\d{6}$/);
    vi.setSystemTime(expiresAt.getTime() - 1);
    await expect(verify(code)).resolves.toBe(true);
    vi.setSystemTime(expiresAt);
    await expect(verify(code)).resolves.toBe(false);
  });

  it('does not acknowledge a duplicate or activate a code while the first send can still fail', async () => {
    const { request, provider, code } = await startPendingDelivery();
    await expect(issue()).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    await expect(verify(code)).resolves.toBe(false);
    expect(deliver).toHaveBeenCalledOnce();

    provider.reject(new Error('mail unavailable'));
    await expect(request).rejects.toThrow('mail unavailable');
    expect(rows).toHaveLength(0);
    vi.setSystemTime(Date.now() + 1);
    await expect(issue()).resolves.toMatchObject({ sent: true });
    await expect(verify(code)).resolves.toBe(false);
    await expect(verify(deliver.mock.calls[1][0])).resolves.toBe(true);
  });

  it('serializes resend clicks and preserves the cooldown over a minute boundary', async () => {
    const { request, provider, code } = await startPendingDelivery();
    await Promise.all([
      expect(issue()).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' }),
      expect(issue()).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' }),
    ]);
    await expect(verify(code)).resolves.toBe(false);
    provider.resolve();
    const { sent, expiresAt } = await request;
    expect(sent).toBe(true);
    await expect(verify(code)).resolves.toBe(true);
    vi.setSystemTime(Date.now() + 59_999);
    await expect(issue()).resolves.toEqual({ sent: false, expiresAt });
    expect(deliver).toHaveBeenCalledOnce();
    vi.setSystemTime(Date.now() + 1);
    await expect(issue()).resolves.toMatchObject({ sent: true });
    expect(deliver).toHaveBeenCalledTimes(2);
  });

  it('keeps the delivered batch active until a resend succeeds and isolates other links', async () => {
    await issue();
    const previous = deliver.mock.calls[0][0];
    vi.setSystemTime(Date.now() + 60_000);
    const { request, provider, code } = await startPendingDelivery();
    await expect(verify(previous)).resolves.toBe(true);
    await expect(issue(second)).resolves.toMatchObject({ sent: true });
    const other = deliver.mock.calls[2][0];
    await expect(verify(other, second)).resolves.toBe(true);
    provider.resolve();
    await expect(request).resolves.toMatchObject({ sent: true });
    await expect(verify(previous)).resolves.toBe(false);
    await expect(verify(code)).resolves.toBe(true);
    await expect(verify(other, second)).resolves.toBe(true);
  });

  it('ignores a delayed provider confirmation after a newer batch has been delivered', async () => {
    const { request, provider, code } = await startPendingDelivery();
    vi.setSystemTime(Date.now() + 60_000);
    const newer = await issue();
    provider.resolve();
    await expect(request).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(verify(code)).resolves.toBe(false);
    await expect(verify(deliver.mock.calls[1][0])).resolves.toBe(true);
    await expect(issue()).resolves.toEqual({ sent: false, expiresAt: newer.expiresAt });
  });

  it('will not activate a code that expired before the provider confirmed delivery', async () => {
    const { request, provider, code } = await startPendingDelivery();
    vi.setSystemTime(Date.now() + 5 * 60_000);
    provider.resolve();
    await expect(request).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(verify(code)).resolves.toBe(false);
    await expect(issue()).resolves.toMatchObject({ sent: true });
  });

  it('rechecks the signing invitation before activating a pending code', async () => {
    const { request, provider } = await startPendingDelivery();
    tx.recipient.findMany.mockResolvedValueOnce([{ ...first, token: 'replaced-link' }]);
    provider.resolve();
    await expect(request).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(rows).toHaveLength(0);
  });

  it('keeps the fourth typo correctable and locks the fifth even under concurrent checks', async () => {
    await issue();
    const code = deliver.mock.calls[0][0];
    await Promise.all(Array.from({ length: 4 }, async () => verify(wrong(code))));
    await expect(verify(code)).resolves.toBe(true);
    expect(rows[0].count).toBe(4);
    await Promise.all(Array.from({ length: 8 }, async () => verify(wrong(code))));
    expect(rows[0].count).toBe(5);
    await expect(verify(code)).resolves.toBe(false);
    await expect(issue()).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    vi.setSystemTime(Date.now() + 60_000);
    await issue();
    const replacement = deliver.mock.calls[1][0];
    await expect(verify(code)).resolves.toBe(false);
    expect(rows[1].count).toBe(0);
    await expect(verify(replacement)).resolves.toBe(true);
  });

  it('isolates different signing links at the same mailbox, including simultaneous sends', async () => {
    await Promise.all([issue(), issue(second)]);
    const code = deliver.mock.calls[0][0];
    const other = deliver.mock.calls[1][0];
    expect(code).not.toBe(other);
    await expect(verify(code, second)).resolves.toBe(false);
    await expect(verify(other, second)).resolves.toBe(true);
    expect(rows.map(({ count }) => count)).toEqual([0, 1]);
    expect(JSON.stringify(rows)).not.toContain(first.token);
    expect(JSON.stringify(rows)).not.toContain(first.email);
    expect(JSON.stringify(mocks.upsert.mock.calls)).not.toContain(first.email.toLowerCase());
  });

  it('keeps document access unchanged but requires the issued email code to complete', async () => {
    const options = {
      recipient: first,
      documentAuthOptions: { globalAccessAuth: ['TWO_FACTOR_AUTH' as const], globalActionAuth: [] },
    };
    await expect(isRecipientAuthorized({ ...options, type: 'ACCESS' })).resolves.toBe(true);
    const authorize = async (token: string) =>
      isRecipientAuthorized({
        ...options,
        type: 'ACCESS_2FA',
        authOptions: { type: 'TWO_FACTOR_AUTH', method: 'email', token },
      });
    await expect(authorize('123456')).resolves.toBe(false);
    await issue();
    await expect(authorize(deliver.mock.calls[0][0])).resolves.toBe(true);
  });

  it('preserves the prior valid code after a mail provider failure and allows a retry', async () => {
    await issue();
    vi.setSystemTime(Date.now() + 60_000);
    deliver.mockRejectedValueOnce(new Error('mail unavailable'));
    await expect(issue()).rejects.toThrow('mail unavailable');
    expect(rows).toHaveLength(1);
    await expect(verify(deliver.mock.calls[0][0])).resolves.toBe(true);
    await expect(issue()).resolves.toMatchObject({ sent: true });
  });

  it('fails closed if the signing invitation changes or challenge storage fails', async () => {
    tx.recipient.findMany.mockResolvedValueOnce([{ ...first, email: 'changed@example.test' }]);
    await expect(issue()).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    tx.rateLimit.create.mockRejectedValueOnce(new Error('unavailable'));
    await expect(issue()).rejects.toThrow('unavailable');
    expect(deliver).not.toHaveBeenCalled();
    tx.rateLimit.findMany.mockRejectedValueOnce(new Error('unavailable'));
    await expect(verify('123456')).rejects.toThrow('unavailable');
  });

  it('preserves the five-per-link and twenty-per-IP request limits', async () => {
    const check = async (identifier: string) => request2FAEmailRateLimit.check({ identifier, ip });
    for (let i = 0; i < 5; i++) {
      await expect(check(first.token)).resolves.toMatchObject({ isLimited: false });
    }
    await expect(check(first.token)).resolves.toMatchObject({ isLimited: true, limit: 5 });
    for (let i = 6; i < 20; i++) {
      await expect(check(String(i))).resolves.toMatchObject({ isLimited: false });
    }
    await expect(check(second.token)).resolves.toMatchObject({ isLimited: true, limit: 20 });
  });

  it.each([undefined, 'observe'])(
    'applies the shared mailbox budget to the eleventh send with mode %s',
    async (mode) => {
      vi.stubEnv('NEXT_PRIVATE_SIGNING_OTP_EMAIL_LIMIT_MODE', mode);
      vi.stubEnv('NEXT_PRIVATE_SIGNING_OTP_EMAIL_LIMIT_PER_HOUR', undefined);
      vi.resetModules();
      const { issueSigningEmailChallenge: send } = await import('./signing-email-challenge');
      for (let i = 0; i < 10; i++) {
        await send({ recipient: i % 2 ? second : first, ip, deliver });
        vi.setSystemTime(Date.now() + 60_000);
      }
      const eleventh = send({ recipient: first, ip, deliver });
      if (mode === 'observe') {
        await expect(eleventh).resolves.toMatchObject({ sent: true });
        expect(deliver).toHaveBeenCalledTimes(11);
        expect(mocks.warning).toHaveBeenCalledWith(
          expect.objectContaining({ count: 11, limit: 10 }),
        );
      } else {
        await expect(eleventh).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
        expect(deliver).toHaveBeenCalledTimes(10);
        await expect(verify(deliver.mock.calls[8][0])).resolves.toBe(true);
      }
    },
  );

  it('can enforce a configured aggregate hourly limit without invalidating another code', async () => {
    vi.stubEnv('NEXT_PRIVATE_SIGNING_OTP_EMAIL_LIMIT_MODE', 'enforce');
    vi.stubEnv('NEXT_PRIVATE_SIGNING_OTP_EMAIL_LIMIT_PER_HOUR', '1');
    vi.resetModules();
    const { issueSigningEmailChallenge: send } = await import('./signing-email-challenge');
    await send({ recipient: first, ip, deliver });
    await expect(send({ recipient: second, ip, deliver })).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
    });
    expect(deliver).toHaveBeenCalledOnce();
    await expect(verify(deliver.mock.calls[0][0])).resolves.toBe(true);
  });
});
