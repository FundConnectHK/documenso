import type { Webhook, WebhookTriggerEvents } from '@prisma/client';

import { AppError, AppErrorCode } from '../../errors/app-error';
import { jobs } from '../../jobs/client';
import { assertWebhookDestination } from './webhook-destination';

type ManualWebhook = {
  webhook: Pick<
    Webhook,
    'id' | 'webhookUrl' | 'enabled' | 'eventTriggers' | 'teamId' | 'updatedAt'
  >;
  event: WebhookTriggerEvents;
  userId: number;
  data: unknown;
  action: 'test' | 'resend';
};

export const queueManualWebhook = async ({
  webhook,
  event,
  userId,
  data,
  action,
}: ManualWebhook) => {
  if (!webhook.enabled || !webhook.eventTriggers.includes(event)) {
    throw new AppError(AppErrorCode.WEBHOOK_INVALID_REQUEST);
  }

  assertWebhookDestination({
    teamId: webhook.teamId,
    url: webhook.webhookUrl,
    webhookId: webhook.id,
    action,
  });

  await jobs.triggerJob({
    name: 'internal.execute-webhook',
    payload: {
      webhookId: webhook.id,
      event,
      data,
      manual: { userId, teamId: webhook.teamId, updatedAt: webhook.updatedAt.toISOString() },
    },
  });
};
