import { prisma } from '@documenso/prisma';

import { integrationAdminWhere } from '../public-api/integration-access';

export type DeleteWebhookByIdOptions = {
  id: string;
  userId: number;
  teamId: number;
};

export const deleteWebhookById = async ({ id, userId, teamId }: DeleteWebhookByIdOptions) => {
  return await prisma.webhook.delete({
    where: {
      id,
      team: integrationAdminWhere({ teamId, userId }),
    },
    select: { id: true },
  });
};
