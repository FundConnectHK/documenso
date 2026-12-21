import type { WebhookTriggerEvents } from '@prisma/client';

import { prisma } from '@documenso/prisma';

import { assertIntegrationAdmin } from '../public-api/integration-access';
import { assertNotPrivateUrl } from './assert-webhook-url';
import { assertWebhookDestination } from './webhook-destination';

export interface CreateWebhookOptions {
  webhookUrl: string;
  eventTriggers: WebhookTriggerEvents[];
  secret: string | null;
  enabled: boolean;
  userId: number;
  teamId: number;
}

export const createWebhook = async ({
  webhookUrl,
  eventTriggers,
  secret,
  enabled,
  userId,
  teamId,
}: CreateWebhookOptions) => {
  await assertIntegrationAdmin({ teamId, userId });
  assertWebhookDestination({ teamId, url: webhookUrl, action: 'create' });

  await assertNotPrivateUrl(webhookUrl, { requirePublicResolution: true });

  return await prisma.webhook.create({
    data: { webhookUrl, eventTriggers, secret, enabled, userId, teamId },
    select: { id: true },
  });
};
