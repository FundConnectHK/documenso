import { prisma } from '@documenso/prisma';

import { integrationAdminWhere } from '../public-api/integration-access';

export type GetWebhookByIdOptions = {
  id: string;
  userId: number;
  teamId: number;
};

export const getWebhookById = async ({ id, userId, teamId }: GetWebhookByIdOptions) => {
  const webhook = await prisma.webhook.findFirstOrThrow({
    where: { id, team: integrationAdminWhere({ teamId, userId }) },
    omit: { secret: true },
  });

  return { ...webhook, secret: null };
};
