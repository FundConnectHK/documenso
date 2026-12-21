import type { Context } from 'hono';

import { setIntegrationProof } from '@documenso/lib/server-only/security/integration-session';

import type { HonoAuthContext } from '../../types/context';
import { createSession, generateSessionToken } from '../session/session';
import { setSessionCookie } from '../session/session-cookies';

type AuthorizeUser = {
  userId: number;
  verifiedTwoFactor?: boolean;
  backupCode?: string;
};

/**
 * Handles creating a session.
 */
export const onAuthorize = async (user: AuthorizeUser, c: Context<HonoAuthContext>) => {
  const metadata = c.get('requestMetadata');

  const sessionToken = generateSessionToken();

  const session = await createSession(sessionToken, user.userId, metadata, user.backupCode);
  if (user.verifiedTwoFactor) {
    await setIntegrationProof(c, session);
  }

  await setSessionCookie(c, sessionToken);
};
