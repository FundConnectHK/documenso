import { ONE_DAY } from '@documenso/lib/constants/time';
import { hashString } from '@documenso/lib/server-only/auth/hash';
import { alphaid } from '@documenso/lib/universal/id';
import { env } from '@documenso/lib/utils/env';
import { buildTeamWhereQuery } from '@documenso/lib/utils/teams';
import { TeamMemberRole } from '@documenso/prisma/client';

import { assertLocalEditorFixture } from './local-integration-admin';

type FixtureTokenOptions = {
  teamId: number;
  userId: number;
  tokenName: string;
  expiresIn: 'ONE_DAY' | null;
};

// Scope tests also need pre-existing manager tokens. Their holders cannot issue new tokens.
export const createApiToken = async ({ teamId, userId, tokenName }: FixtureTokenOptions) => {
  assertLocalEditorFixture();

  if (
    !/^\d+$/.test(env('TEST_WORKER_INDEX') ?? '') ||
    !Number.isSafeInteger(teamId) ||
    teamId < 1 ||
    !Number.isSafeInteger(userId) ||
    userId < 1
  ) {
    throw new Error('Expected a local Playwright worker and seeded IDs.');
  }

  const { prisma } = await import('@documenso/prisma');
  const [user, team] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { email: true } }),
    prisma.team.findFirst({
      where: buildTeamWhereQuery({
        teamId,
        userId,
        roles: [TeamMemberRole.ADMIN, TeamMemberRole.MANAGER],
      }),
      select: { organisation: { select: { owner: { select: { email: true } } } } },
    }),
  ]);

  // seedUser() generates both identities using the same 10-digit hex alphabet.
  const seeded = /^[0-9a-f]{10}@test\.documenso\.com$/;
  if (!user || !team || !seeded.test(user.email) || !seeded.test(team.organisation.owner.email)) {
    throw new Error('Expected a seeded test user and a seeded test organisation.');
  }

  const token = `api_${alphaid(16)}`;
  const { id } = await prisma.apiToken.create({
    data: {
      teamId,
      userId,
      name: tokenName,
      token: hashString(token),
      expires: new Date(Date.now() + ONE_DAY),
    },
    select: { id: true },
  });
  return { id, token };
};
