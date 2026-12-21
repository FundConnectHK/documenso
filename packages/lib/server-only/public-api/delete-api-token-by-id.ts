import { prisma } from '@documenso/prisma';

import { integrationAdminWhere } from './integration-access';

export type DeleteTokenByIdOptions = {
  id: number;
  userId: number;
  teamId: number;
};

export const deleteTokenById = async ({ id, userId, teamId }: DeleteTokenByIdOptions) => {
  await prisma.apiToken.delete({
    where: { id, teamId, team: integrationAdminWhere({ teamId, userId }) },
    select: { id: true },
  });
};
