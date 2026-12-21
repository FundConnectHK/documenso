import type { Prisma } from '@prisma/client';
import { WebhookCallStatus } from '@prisma/client';

import { assertIntegrationAdmin } from '@documenso/lib/server-only/public-api/integration-access';
import { executeWebhookCall } from '@documenso/lib/server-only/webhooks/execute-webhook-call';
import { prisma } from '@documenso/prisma';

import type { JobRunIO } from '../../client/_internal/job';
import type { TExecuteWebhookJobDefinition } from './execute-webhook';

export const run = async ({
  payload,
  io: _io,
}: {
  payload: TExecuteWebhookJobDefinition;
  io: JobRunIO;
}) => {
  const { event, webhookId, data } = payload;

  const webhook = await prisma.webhook.findUniqueOrThrow({
    where: {
      id: webhookId,
    },
  });

  const { webhookUrl: url, secret, teamId } = webhook;
  const { manual } = payload;

  if (!webhook.enabled || !webhook.eventTriggers.includes(event)) {
    throw new Error('Webhook is not enabled for this event');
  }

  if (manual) {
    if (teamId !== manual.teamId || webhook.updatedAt.toISOString() !== manual.updatedAt) {
      throw new Error('Webhook changed after enqueue');
    }
    await assertIntegrationAdmin({ teamId, userId: manual.userId });
  }

  const payloadData = {
    event,
    payload: data,
    createdAt: new Date().toISOString(),
    webhookEndpoint: url,
  };

  const result = await executeWebhookCall({
    teamId,
    webhookId,
    url,
    body: payloadData,
    secret,
    action: manual ? 'manual' : 'automatic',
  });

  await prisma.webhookCall.create({
    data: {
      url,
      event,
      status: result.success ? WebhookCallStatus.SUCCESS : WebhookCallStatus.FAILED,
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
      requestBody: { payload: data } as Prisma.InputJsonValue,
      responseCode: result.responseCode,
      webhookId: webhook.id,
    },
  });

  if (!result.success) {
    throw new Error(`Webhook execution failed with status ${result.responseCode}`);
  }

  return {
    success: true,
    status: result.responseCode,
  };
};
