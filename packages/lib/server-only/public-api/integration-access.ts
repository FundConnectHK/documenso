import { TeamMemberRole } from '@prisma/client';

import { prisma } from '@documenso/prisma';

import { AppError, AppErrorCode } from '../../errors/app-error';
import { buildTeamWhereQuery } from '../../utils/teams';

export type IntegrationActor = { teamId: number; userId: number };

const isListedId = (list: string | undefined, id: number) =>
  Number.isSafeInteger(id) &&
  id > 0 &&
  list?.split(',').some((value) => value.trim() === String(id));

export const isZapierToken = (id: number) =>
  isListedId(process.env.NEXT_PRIVATE_ZAPIER_TOKEN_IDS, id);

const denyAccess = () =>
  new AppError(AppErrorCode.UNAUTHORIZED, {
    message: 'An authorised integration administrator is required.',
    statusCode: 403,
  });

export const integrationAdminWhere = ({ teamId, userId }: IntegrationActor) => {
  if (
    !Number.isSafeInteger(teamId) ||
    teamId < 1 ||
    !isListedId(process.env.NEXT_PRIVATE_INTEGRATION_ADMIN_USER_IDS, userId)
  ) {
    throw denyAccess();
  }

  return buildTeamWhereQuery({ teamId, userId, roles: [TeamMemberRole.ADMIN] });
};

export const assertIntegrationAdmin = async (actor: IntegrationActor) => {
  const team = await prisma.team.findFirst({
    where: integrationAdminWhere(actor),
    select: { id: true },
  });

  if (!team) {
    throw denyAccess();
  }
};
