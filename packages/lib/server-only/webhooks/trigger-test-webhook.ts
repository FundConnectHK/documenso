import type { WebhookTriggerEvents } from '@prisma/client';

import { getWebhookById } from './get-webhook-by-id';
import { queueManualWebhook } from './queue-manual-webhook';
import { generateSampleWebhookPayload } from './trigger/generate-sample-data';

export type TriggerTestWebhookOptions = {
  id: string;
  event: WebhookTriggerEvents;
  userId: number;
  teamId: number;
};

export const triggerTestWebhook = async ({
  id,
  event,
  userId,
  teamId,
}: TriggerTestWebhookOptions) => {
  const webhook = await getWebhookById({ id, userId, teamId });
  const sample = generateSampleWebhookPayload(event, webhook.webhookUrl);

  await queueManualWebhook({ webhook, event, userId, data: sample, action: 'test' });
  return { success: true, message: 'Test webhook triggered successfully' };
};
