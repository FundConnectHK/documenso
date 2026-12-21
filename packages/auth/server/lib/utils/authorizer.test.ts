import type { Session } from '@prisma/client';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppError } from '@documenso/lib/errors/app-error';
import { disableTwoFactorAuthentication } from '@documenso/lib/server-only/2fa/disable-2fa';
import { getBackupCodes } from '@documenso/lib/server-only/2fa/get-backup-code';
import { viewBackupCodes } from '@documenso/lib/server-only/2fa/view-backup-codes';
import { assertIntegrationSession } from '@documenso/lib/server-only/security/integration-session';
import { disableUser } from '@documenso/lib/server-only/user/disable-user';
import { enableUser } from '@documenso/lib/server-only/user/enable-user';
import { symmetricEncrypt } from '@documenso/lib/universal/crypto';

import type { HonoAuthContext } from '../../types/context';
import { onAuthorize } from './authorizer';
import { getOptionalSession } from './get-session';

const mocks = vi.hoisted(() => ({
  key: 'local-only-backup-test',
  create: vi.fn(),
  find: vi.fn(),
  transaction: vi.fn(),
  query: vi.fn(),
  update: vi.fn(),
  removeSessions: vi.fn(),
  audit: vi.fn(),
}));
vi.mock('@documenso/lib/constants/crypto', () => ({ DOCUMENSO_ENCRYPTION_KEY: mocks.key }));
vi.mock('@documenso/lib/server-only/2fa/verify-2fa-token', () => ({
  verifyTwoFactorAuthenticationToken: ({ totpCode }: { totpCode: string }) =>
    totpCode === 'valid-totp',
}));
vi.mock('@documenso/prisma', () => ({
  prisma: {
    $transaction: mocks.transaction,
    user: { findFirst: () => ({ id: 17 }), update: mocks.update },
    session: { findUnique: mocks.find },
  },
}));

const testUser = () => ({
  id: 17,
  email: 'test@example.org',
  disabled: false,
  twoFactorEnabled: true,
  twoFactorSecret: 'test-only-secret',
  twoFactorBackupCodes: symmetricEncrypt({
    key: mocks.key,
    data: JSON.stringify(['recovery', 'another']),
  }),
});

let user: ReturnType<typeof testUser>;

const app = new Hono<HonoAuthContext>();
app.onError((error, c) =>
  error instanceof AppError
    ? c.json({ code: error.code, statusCode: error.statusCode }, 401)
    : c.text('transaction failed', 500),
);
app.get('/login/:factor', async (c) => {
  c.set('requestMetadata', {});
  const factor = c.req.param('factor');
  await onAuthorize(
    {
      userId: 17,
      verifiedTwoFactor: factor !== 'no-proof',
      backupCode: factor === 'recovery' || factor === 'another' ? factor : undefined,
    },
    c,
  );
  return c.text('ok');
});
app.get('/manage', async (c) => {
  const state = await getOptionalSession(c);
  if (!state.session) {
    return c.text('not signed in', 401);
  }
  try {
    await assertIntegrationSession({ ...state, req: c.req.raw });
    return c.text('ok');
  } catch {
    return c.text('fresh MFA required', 403);
  }
});

const login = async (factor: string) => {
  const response = await app.request('/login/' + factor);
  expect(response.status).toBe(200);
  return response.headers.getSetCookie().map((header) => header.split(';')[0]);
};
const access = async (cookies: string[]) =>
  (await app.request('/manage', { headers: { cookie: cookies.join('; ') } })).status;

describe('integration MFA binding through the real session and Cookie handlers', () => {
  beforeEach(() => {
    vi.stubEnv('NEXTAUTH_SECRET', 'local-only-session-cookie-test');
    user = testUser();
    let sessions = new Map<string, Session>();
    mocks.create.mockImplementation(({ data }) => sessions.set(data.id, data));
    mocks.removeSessions.mockImplementation(({ where }) => {
      for (const [id, session] of sessions) {
        if (session.userId === where.userId) {
          sessions.delete(id);
        }
      }
    });
    mocks.query.mockImplementation((parts: TemplateStringsArray, id: number) => {
      const sql = parts.join('?');
      expect(sql).toContain('"disabled" = false');
      expect(sql).toContain(sql.includes('twoFactorBackupCodes') ? 'FOR UPDATE' : 'FOR SHARE');
      return id === user.id && !user.disabled ? [{ ...user }] : [];
    });
    mocks.update.mockImplementation(({ data }) => {
      user = { ...user, ...data };
    });
    const tx = {
      $queryRaw: mocks.query,
      session: { create: mocks.create, deleteMany: mocks.removeSessions },
      user: {
        update: mocks.update,
        updateMany: ({
          where,
          data,
        }: {
          where: Partial<typeof user>;
          data: Partial<typeof user>;
        }) => {
          if (Object.entries(where).some(([key, value]) => Reflect.get(user, key) !== value)) {
            return { count: 0 };
          }
          mocks.update({ data });
          return { count: 1 };
        },
      },
      userSecurityAuditLog: { create: mocks.audit },
      apiToken: { updateMany: vi.fn() },
      webhook: { updateMany: vi.fn() },
      verificationToken: { updateMany: vi.fn() },
      passwordResetToken: { updateMany: vi.fn() },
      passkey: { deleteMany: vi.fn() },
    };
    // Model the single user's transaction lock and roll back writes on rejected commits.
    let queue = Promise.resolve();
    mocks.transaction.mockImplementation(
      async (operation: (client: typeof tx) => Promise<unknown>) => {
        const result = queue.then(async () => {
          const previous = { user, sessions: new Map(sessions) };
          try {
            return await operation(tx);
          } catch (error) {
            user = previous.user;
            sessions = previous.sessions;
            throw error;
          }
        });
        queue = result.then(
          () => undefined,
          () => undefined,
        );
        return result;
      },
    );
    mocks.find.mockImplementation(({ where }) => {
      const session = sessions.get(where.id);
      return session && { ...session, user: { id: 17, twoFactorEnabled: true } };
    });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetAllMocks();
  });
  it('rejects a new non-MFA session even if an older proof is present', async () => {
    const cookies = await login('mfa');
    expect(cookies).toHaveLength(2);
    expect(await access(cookies)).toBe(200);
    expect(mocks.find).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ user: { disabled: false } }) }),
    );
    const basic = await login('no-proof');
    expect(basic).toHaveLength(1);
    expect(await access(basic)).toBe(403);
    expect(
      await access([...basic, ...cookies.filter((line) => line.includes('integrationMfa='))]),
    ).toBe(403);
    mocks.find.mockResolvedValueOnce(null);
    expect(await access(cookies)).toBe(401);
  });

  it('issues one session and one integration proof for concurrent use of one backup code', async () => {
    const results = await Promise.all([
      app.request('/login/recovery'),
      app.request('/login/recovery'),
    ]);
    const [accepted, denied] = results.sort((a, b) => a.status - b.status);
    expect(accepted.status).toBe(200);
    expect(
      await access(accepted.headers.getSetCookie().map((cookie) => cookie.split(';')[0])),
    ).toBe(200);
    expect(denied.status).toBe(401);
    expect(await denied.json()).toEqual({ code: 'INVALID_TWO_FACTOR_CODE', statusCode: 401 });
    expect(denied.headers.getSetCookie()).toEqual([]);
    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(mocks.audit).toHaveBeenCalledTimes(1);
    expect(getBackupCodes({ user })).toEqual(['another']);
    expect(await access(await login('another'))).toBe(200);
    expect(getBackupCodes({ user })).toEqual([]);
  });

  it('does not spend a backup code or issue cookies on a failed transaction', async () => {
    mocks.audit.mockRejectedValueOnce(new Error('failed to commit audit'));
    const failed = await app.request('/login/recovery');
    expect(failed.status).toBe(500);
    expect(failed.headers.getSetCookie()).toEqual([]);
    expect(getBackupCodes({ user })).toEqual(['recovery', 'another']);
    expect(await access(await login('recovery'))).toBe(200);
  });

  it('returns only remaining codes and refuses a stale disable-2FA request', async () => {
    const previous = user;
    expect(await viewBackupCodes({ user, token: 'valid-totp' })).toEqual(['recovery', 'another']);
    expect(await viewBackupCodes({ user, token: 'recovery' })).toEqual(['another']);
    await expect(viewBackupCodes({ user: previous, token: 'recovery' })).rejects.toMatchObject({
      code: 'INCORRECT_TWO_FACTOR_CODE',
    });
    expect((await app.request('/login/recovery')).status).toBe(401);
    await expect(
      disableTwoFactorAuthentication({ user: previous, backupCode: 'recovery' }),
    ).rejects.toMatchObject({
      code: 'INCORRECT_TWO_FACTOR_CODE',
    });
    expect(user.twoFactorEnabled).toBe(true);
    await disableTwoFactorAuthentication({ user, backupCode: 'another' });
    expect(user.twoFactorEnabled).toBe(false);
    expect(user.twoFactorBackupCodes).toBeNull();
  });

  it('rolls back account disablement when session revocation fails', async () => {
    const loginCookies = await login('mfa');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      mocks.removeSessions.mockRejectedValueOnce(new Error('session store unavailable'));
      await expect(disableUser({ id: user.id })).rejects.toThrow('session store unavailable');
      expect(user.disabled).toBe(false);
      expect(await access(loginCookies)).toBe(200);
    } finally {
      log.mockRestore();
    }
  });

  it('revokes all sessions and their proofs permanently when the account is disabled', async () => {
    const mfa = await login('mfa');
    const basic = await login('no-proof');
    await disableUser({ id: user.id });
    expect(mocks.removeSessions).toHaveBeenCalledExactlyOnceWith({ where: { userId: 17 } });
    expect((await app.request('/login/mfa')).status).toBe(401);
    expect((await app.request('/login/recovery')).status).toBe(401);
    expect(mocks.create).toHaveBeenCalledTimes(2);
    await enableUser({ id: user.id });
    expect(await access(mfa)).toBe(401);
    expect(await access(basic)).toBe(401);
    expect(await access(await login('recovery'))).toBe(200);
  });
});
