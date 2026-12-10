import { WebhookTriggerEvents } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { JobRunIO } from '../../../jobs/client/_internal/job';
import type { Json } from '../../../jobs/client/_internal/json';
import { triggerWebhook } from './trigger-webhook';

const mocks = vi.hoisted(() => ({ findSubscribers: vi.fn(), enqueue: vi.fn() }));
vi.mock('../../../jobs/client', () => ({ jobs: { triggerJob: mocks.enqueue } }));
vi.mock('../get-all-webhooks-by-event-trigger', () => ({
  getAllWebhooksByEventTrigger: mocks.findSubscribers,
}));

describe('triggerWebhook with a retryable job runner', () => {
  beforeEach(() => vi.resetAllMocks());

  it('propagates a failed enqueue and does not repeat a previously queued subscriber', async () => {
    const unsuccessful = new Error('Queue unavailable');
    mocks.findSubscribers.mockResolvedValue([{ id: 'first' }, { id: 'second' }]);
    mocks.enqueue.mockResolvedValueOnce(undefined).mockRejectedValueOnce(unsuccessful);

    const tasks = new Map<string, Json | void>();
    const retryWith: Pick<JobRunIO, 'runTask'> = {
      runTask: async <T extends Json | void>(key: string, action: () => Promise<T>) => {
        if (tasks.has(key)) {
          return tasks.get(key) as T;
        }
        const result = await action();
        tasks.set(key, result);
        return result;
      },
    };
    const options = {
      event: WebhookTriggerEvents.DOCUMENT_COMPLETED,
      userId: 12,
      teamId: 42,
      data: { id: 23001 },
      retryWith,
    };

    await expect(triggerWebhook(options)).rejects.toBe(unsuccessful);
    await expect(triggerWebhook(options)).resolves.toBeUndefined();

    expect(mocks.findSubscribers).toHaveBeenCalledTimes(1);
    expect(mocks.enqueue.mock.calls.map(([call]) => call.payload.webhookId)).toEqual([
      'first',
      'second',
      'second',
    ]);
  });
});
