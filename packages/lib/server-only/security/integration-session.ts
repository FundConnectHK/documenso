import type { Context } from 'hono';
import { setSignedCookie } from 'hono/cookie';
import { parseSigned } from 'hono/utils/cookie';

import { useSecureCookies } from '../../constants/auth';
import { AppError, AppErrorCode } from '../../errors/app-error';
import { env } from '../../utils/env';

const cookieName = useSecureCookies ? '__Host-integrationMfa' : 'integrationMfa';
const lifetimeSeconds = 10 * 60;

type Session = { id: string; userId: number; createdAt: Date };
type IntegrationContext = {
  req: Request;
  user: { id: number; twoFactorEnabled?: boolean } | null;
  session: Session | null;
};

const proof = (session: Session) => `integration-mfa:v1:${session.userId}:${session.id}`;

export const setIntegrationProof = async (c: Context, session: Session) => {
  const secret = env('NEXTAUTH_SECRET');
  if (!secret) {
    throw new AppError(AppErrorCode.NOT_SETUP);
  }

  await setSignedCookie(c, cookieName, proof(session), secret, {
    httpOnly: true,
    secure: useSecureCookies,
    path: '/',
    sameSite: 'strict',
    maxAge: lifetimeSeconds,
  });
};

export const assertIntegrationSession = async ({ session, req, user }: IntegrationContext) => {
  const secret = env('NEXTAUTH_SECRET');
  const age = session ? Date.now() - session.createdAt.getTime() : Infinity;
  if (
    secret &&
    session &&
    user?.twoFactorEnabled &&
    user.id === session.userId &&
    age >= 0 &&
    age < lifetimeSeconds * 1000
  ) {
    // Only an actual MFA login gets this signed, session-bound proof. A fresh
    // OAuth or email-verification session with MFA enabled isn't sufficient.
    const cookies = await parseSigned(req.headers.get('cookie') ?? '', secret, cookieName);
    if (cookies[cookieName] === proof(session)) {
      return;
    }
  }

  throw new AppError(AppErrorCode.TWO_FACTOR_AUTH_FAILED, {
    statusCode: 403,
    message:
      'Sign in again with your password and two-factor authentication to manage integrations.',
  });
};
