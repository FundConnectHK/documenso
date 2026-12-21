import type { Webhook } from '@prisma/client';

import { prisma } from '@documenso/prisma';

import { integrationAdminWhere } from '../public-api/integration-access';
import { assertNotPrivateUrl } from './assert-webhook-url';
import { assertWebhookDestination } from './webhook-destination';

export type EditWebhookOptions = {
  id: string;
  data: Pick<Webhook, 'webhookUrl' | 'eventTriggers' | 'secret' | 'enabled'>;
  userId: number;
  teamId: number;
};

export const editWebhook = async ({ id, data, userId, teamId }: EditWebhookOptions) => {
  const team = integrationAdminWhere({ teamId, userId });
  const { webhookUrl, eventTriggers, enabled, secret } = data;
  assertWebhookDestination({ teamId, url: webhookUrl, webhookId: id, action: 'edit' });

  await assertNotPrivateUrl(webhookUrl, { requirePublicResolution: true });

  return await prisma.webhook.update({
    where: {
      id,
      team,
      // Never forward a stored secret to a new destination.
      ...(!secret && { OR: [{ webhookUrl }, { secret: null }, { secret: '' }] }),
    },
    data: { webhookUrl, eventTriggers, enabled, ...(secret && { secret }) },
    select: { id: true },
  });
};
