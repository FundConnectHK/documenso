import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { assertIntegrationSession, setIntegrationProof } from './integration-session';

const session = { id: 'local-session-id', createdAt: new Date(1234567), userId: 13 };
const user = { id: 13, twoFactorEnabled: true };
const request = (cookie: string) => new Request('https://example.test/', { headers: { cookie } });

const issue = async () => {
  const app = new Hono();
  app.get('/', async (c) => {
    await setIntegrationProof(c, session);
    return c.text('ok');
  });
  const response = await app.request('/');
  const cookie = response.headers.get('set-cookie') ?? '';
  expect(cookie).toMatch(/HttpOnly/i);
  expect(cookie).toMatch(/SameSite=Strict/i);
  expect(cookie).toMatch(/Max-Age=600/);
  return cookie.split(';')[0];
};

describe('integration administration requires fresh proof of MFA', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(session.createdAt);
    vi.stubEnv('NEXTAUTH_SECRET', 'integration-local-only-123456789');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('checks the server session lifetime even if a browser retains the cookie', async () => {
    const req = request(await issue());
    await expect(assertIntegrationSession({ session, user, req })).resolves.toBeUndefined();
    vi.advanceTimersByTime(600_000);
    await expect(assertIntegrationSession({ session, user, req })).rejects.toMatchObject({
      statusCode: 403,
    });
  });

  it('denies missing or altered proofs and never upgrades another session', async () => {
    const proof = await issue();
    const req = request(proof);
    for (const ctx of [
      { session, user, req: request('') },
      { session, user, req: request(proof.replace('local-session-id', 'another-id')) },
      { session: null, user, req },
      { session: { ...session, id: 'a-new-session' }, user, req },
      { session, user: { ...user, id: 14 }, req },
      { session, user: { ...user, twoFactorEnabled: false }, req },
    ]) {
      await expect(assertIntegrationSession(ctx)).rejects.toMatchObject({ statusCode: 403 });
    }
  });
});
