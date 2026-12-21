import { prisma } from '@documenso/prisma';

import { integrationAdminWhere } from '../public-api/integration-access';

export const getWebhooksByTeamId = async (teamId: number, userId: number) => {
  const hooks = await prisma.webhook.findMany({
    where: { team: integrationAdminWhere({ teamId, userId }) },
    omit: { secret: true },
    orderBy: { createdAt: 'desc' },
  });

  return hooks.map((hook) => ({ ...hook, secret: null }));
};
