import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AppError } from '@documenso/lib/errors/app-error';

import type { HonoAuthContext } from '../types/context';
import { emailPasswordRoute } from './email-password';

const mocks = vi.hoisted(() => ({
  loginLimit: vi.fn(),
  factor: vi.fn(),
  findUser: vi.fn(),
  compare: vi.fn(),
  verifyMfa: vi.fn(),
  audit: vi.fn(),
  authorize: vi.fn(),
  resendLimit: vi.fn(),
  latest: vi.fn(),
  queue: vi.fn(),
}));

vi.mock('@documenso/prisma', () => ({
  prisma: { user: { findFirst: mocks.findUser }, userSecurityAuditLog: { create: mocks.audit } },
}));
vi.mock('@node-rs/bcrypt', () => ({ compare: mocks.compare }));
vi.mock('@documenso/lib/constants/auth', () => ({}));
vi.mock('@documenso/lib/jobs/client', () => ({ jobsClient: { triggerJob: mocks.queue } }));
vi.mock('@documenso/lib/server-only/2fa/disable-2fa', () => ({}));
vi.mock('@documenso/lib/server-only/2fa/enable-2fa', () => ({}));
vi.mock('@documenso/lib/server-only/2fa/setup-2fa', () => ({}));
vi.mock('@documenso/lib/server-only/2fa/validate-2fa', () => ({
  validateTwoFactorAuthentication: mocks.verifyMfa,
}));
vi.mock('@documenso/lib/server-only/2fa/view-backup-codes', () => ({}));
vi.mock('@documenso/lib/server-only/rate-limit/login-factor', () => ({
  verifyLoginFactor: mocks.factor,
}));
vi.mock('@documenso/lib/server-only/rate-limit/rate-limits', () => ({
  loginRateLimit: { check: mocks.loginLimit },
  resendVerifyEmailRateLimit: { check: mocks.resendLimit },
}));
vi.mock('@documenso/lib/server-only/user/create-user', () => ({}));
vi.mock('@documenso/lib/server-only/user/forgot-password', () => ({}));
vi.mock('@documenso/lib/server-only/user/get-most-recent-email-verification-token', () => ({
  getMostRecentEmailVerificationToken: mocks.latest,
}));
vi.mock('@documenso/lib/server-only/user/get-user-by-reset-token', () => ({}));
vi.mock('@documenso/lib/server-only/user/reset-password', () => ({}));
vi.mock('@documenso/lib/server-only/user/service-accounts/deleted-account', () => ({
  deletedServiceAccountEmail: () => 'deleted@example.org',
}));
vi.mock('@documenso/lib/server-only/user/service-accounts/legacy-service-account', () => ({
  legacyServiceAccountEmail: () => 'legacy@example.org',
}));
vi.mock('@documenso/lib/server-only/user/update-password', () => ({}));
vi.mock('@documenso/lib/server-only/user/verify-email', () => ({}));
vi.mock('../lib/session/session', () => ({}));
vi.mock('../lib/session/session-cookies', () => ({ getCsrfCookie: () => 'test-csrf' }));
vi.mock('../lib/utils/authorizer', () => ({ onAuthorize: mocks.authorize }));
vi.mock('../lib/utils/get-session', () => ({}));

const app = new Hono<HonoAuthContext>()
  .use(async (c, next) => {
    c.set('requestMetadata', { ipAddress: '192.0.2.1' });
    await next();
  })
  .route('/', emailPasswordRoute);

app.onError((error, c) => {
  if (error instanceof AppError) {
    const status = error.statusCode === 429 || error.statusCode === 401 ? error.statusCode : 500;
    return c.json({ code: error.code }, status);
  }
  if (error instanceof HTTPException) {
    return error.getResponse();
  }
  throw error;
});

const login = async (extra: Record<string, string> = {}) =>
  app.request('/authorize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'Test@example.org',
      password: 'test-only',
      csrfToken: 'test-csrf',
      ...extra,
    }),
  });

const user = { id: 17, emailVerified: true, password: 'test-hash', twoFactorEnabled: true };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.findUser.mockResolvedValue(user);
  mocks.loginLimit.mockResolvedValue({
    isLimited: false,
    limit: 10,
    remaining: 9,
    reset: new Date(Date.now() + 60_000),
  });
  mocks.factor.mockImplementation(async ({ verify }) => ({ valid: await verify() }));
  mocks.compare.mockResolvedValue(true);
  mocks.verifyMfa.mockResolvedValue(true);
});

describe('password login', () => {
  it('counts the initial password check but never treats the MFA prompt as a failure', async () => {
    const response = await login();
    expect(await response.json()).toMatchObject({ code: 'TWO_FACTOR_MISSING_CREDENTIALS' });
    expect(mocks.loginLimit).toHaveBeenCalledWith({
      identifier: 'test@example.org',
      ip: '192.0.2.1',
    });
    expect(mocks.factor).toHaveBeenCalledTimes(1);
    expect(mocks.factor.mock.calls[0][0].factor).toBe('password');
    expect(mocks.verifyMfa).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
    expect(mocks.authorize).not.toHaveBeenCalled();
  });

  it.each(['totpCode', 'backupCode'])(
    'requires actual validation of %s before issuing proof',
    async (type) => {
      mocks.verifyMfa.mockResolvedValueOnce(false);
      const rejected = await login({ [type]: 'invalid' });
      expect(rejected.status).toBe(401);
      expect(await rejected.json()).toMatchObject({ code: 'INVALID_TWO_FACTOR_CODE' });
      expect(mocks.factor.mock.calls[1][0].factor).toBe('mfa');
      expect(mocks.authorize).not.toHaveBeenCalled();
      expect((await login({ [type]: 'valid' })).status).toBe(201);
      expect(mocks.authorize.mock.calls[0][0]).toEqual({
        userId: 17,
        verifiedTwoFactor: true,
        ...(type === 'backupCode' ? { backupCode: 'valid' } : {}),
      });
    },
  );

  it('does not consume a backup code when the TOTP check takes precedence', async () => {
    expect((await login({ totpCode: 'valid', backupCode: 'unused' })).status).toBe(201);
    expect(mocks.authorize.mock.calls[0][0]).toEqual({ userId: 17, verifiedTwoFactor: true });
  });

  it('continues to allow non-MFA accounts without issuing a second-factor proof', async () => {
    mocks.findUser.mockResolvedValue({ ...user, twoFactorEnabled: false });
    expect((await login()).status).toBe(201);
    expect(mocks.authorize.mock.calls[0][0]).toEqual({ userId: 17, verifiedTwoFactor: false });
  });

  it('rejects incorrect passwords and unknown users before reaching MFA', async () => {
    mocks.compare.mockResolvedValue(false);
    const denied = await login({ totpCode: 'test' });
    mocks.findUser.mockResolvedValue(null);
    const unknown = await login({ totpCode: 'test' });
    expect(await denied.json()).toEqual(await unknown.json());
    expect(mocks.factor).toHaveBeenCalledTimes(2);
    expect(mocks.verifyMfa).not.toHaveBeenCalled();
    expect(mocks.authorize).not.toHaveBeenCalled();
  });

  it('returns 429 with Retry-After for both the shared limiter and a cooldown', async () => {
    const limit = { isLimited: true, limit: 5, remaining: 0, reset: new Date(Date.now() + 60_000) };
    mocks.loginLimit.mockResolvedValueOnce(limit);
    const rejected = await login();
    expect(rejected.status).toBe(429);
    expect(rejected.headers.get('Retry-After')).toBeTruthy();
    expect(mocks.findUser).not.toHaveBeenCalled();
    mocks.factor
      .mockResolvedValueOnce({ valid: true })
      .mockResolvedValueOnce({ valid: false, limit });
    const blocked = await login({ totpCode: 'test' });
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('Retry-After')).toBeTruthy();
    expect(mocks.authorize).not.toHaveBeenCalled();
  });
});

describe('automatic email confirmation on login', () => {
  const unverified = {
    ...user,
    email: 'test@example.org',
    twoFactorEnabled: false,
    emailVerified: false,
  };
  it('does not repeat a fresh confirmation or send mail for a disabled account', async () => {
    mocks.findUser.mockResolvedValue(unverified);
    mocks.latest.mockResolvedValue({
      createdAt: new Date(),
      expires: new Date(Date.now() + 600_000),
    });
    await login();
    mocks.findUser.mockResolvedValue({ ...unverified, disabled: true });
    mocks.latest.mockResolvedValue(null);
    await login();
    expect(mocks.queue).not.toHaveBeenCalled();
    expect(mocks.resendLimit).not.toHaveBeenCalled();
    expect(mocks.authorize).not.toHaveBeenCalled();
  });

  it('shares the hourly confirmation quota with manual requests', async () => {
    mocks.findUser.mockResolvedValue(unverified);
    mocks.latest.mockResolvedValue(null);
    mocks.resendLimit.mockResolvedValueOnce({ isLimited: false }).mockResolvedValue({
      isLimited: true,
      reset: new Date(Date.now() + 60000),
      remaining: 0,
      limit: 3,
    });
    await login();
    await login();
    expect(mocks.queue).toHaveBeenCalledExactlyOnceWith({
      name: 'send.signup.confirmation.email',
      payload: { email: unverified.email },
    });
    const manual = await app.request('/resend-verify-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'TEST@example.org' }),
    });
    expect(manual.status).toBe(429);
    expect(mocks.resendLimit.mock.calls.map(([data]) => data.identifier)).toEqual(
      Array(3).fill(unverified.email),
    );
    expect(mocks.queue).toHaveBeenCalledTimes(1);
    expect(mocks.authorize).not.toHaveBeenCalled();
  });
});
