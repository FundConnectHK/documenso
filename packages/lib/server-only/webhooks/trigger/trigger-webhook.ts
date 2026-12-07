import type { WebhookTriggerEvents } from '@prisma/client';

import { jobs } from '../../../jobs/client';
import type { JobRunIO } from '../../../jobs/client/_internal/job';
import { getAllWebhooksByEventTrigger } from '../get-all-webhooks-by-event-trigger';

export type TriggerWebhookOptions = {
  event: WebhookTriggerEvents;
  data: Record<string, unknown>;
  userId: number;
  teamId: number;
  retryWith?: Pick<JobRunIO, 'runTask'>;
};

export const triggerWebhook = async ({
  event,
  data,
  userId,
  teamId,
  retryWith,
}: TriggerWebhookOptions) => {
  const findSubscribers = () => getAllWebhooksByEventTrigger({ event, userId, teamId });
  const enqueue = async (webhookId: string) => {
    await jobs.triggerJob({
      name: 'internal.execute-webhook',
      payload: { event, webhookId, data },
    });
  };

  if (retryWith) {
    const webhookIds = await retryWith.runTask(`find-webhook-subscribers-${event}`, async () =>
      (await findSubscribers()).map(({ id }) => id),
    );
    // Retry failed enqueue operations without duplicating ones that already succeeded.
    // Wait for every attempt before the parent job can retry on the local runner.
    const results = await Promise.allSettled(
      webhookIds.map((id) =>
        retryWith.runTask(`enqueue-webhook-${event}-${id}`, async () => await enqueue(id)),
      ),
    );
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) {
      throw failure.reason;
    }
    return;
  }

  try {
    const registeredWebhooks = await findSubscribers();

    if (registeredWebhooks.length === 0) {
      return;
    }

    await Promise.allSettled(registeredWebhooks.map(({ id }) => enqueue(id)));
  } catch (err) {
    console.error(err);
    throw new Error(`Failed to trigger webhook`);
  }
};
