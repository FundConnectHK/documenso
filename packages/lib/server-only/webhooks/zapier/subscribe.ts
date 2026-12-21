import { WebhookTriggerEvents } from '@prisma/client';
import { z } from 'zod';

import { createWebhook } from '../create-webhook';
import { authoriseZapierWebhook, zapierError } from './authorise-webhook';

const ZSubscription = z.object({
  webhookUrl: z.string().url(),
  eventTrigger: z.nativeEnum(WebhookTriggerEvents),
});

export const subscribeHandler = async (req: Request) => {
  try {
    const actor = await authoriseZapierWebhook(req);
    const input = ZSubscription.safeParse(await req.json());
    if (!input.success) {
      return Response.json({ message: 'Invalid subscription' }, { status: 400 });
    }

    const { webhookUrl, eventTrigger } = input.data;
    const webhook = await createWebhook({
      ...actor,
      webhookUrl,
      eventTriggers: [eventTrigger],
      secret: null,
      enabled: true,
    });

    return Response.json(webhook);
  } catch (err) {
    return zapierError(err);
  }
};
