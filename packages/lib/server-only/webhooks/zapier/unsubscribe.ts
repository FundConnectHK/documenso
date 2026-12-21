import { z } from 'zod';

import { prisma } from '@documenso/prisma';

import { integrationAdminWhere } from '../../public-api/integration-access';
import { assertWebhookDestination } from '../webhook-destination';
import { authoriseZapierWebhook, zapierError } from './authorise-webhook';

export const unsubscribeHandler = async (req: Request) => {
  try {
    const actor = await authoriseZapierWebhook(req);
    const input = z.object({ webhookId: z.string().min(1) }).safeParse(await req.json());
    if (!input.success) {
      return Response.json({ message: 'Invalid subscription' }, { status: 400 });
    }

    const where = {
      id: input.data.webhookId,
      ...actor,
      secret: null,
      team: integrationAdminWhere(actor),
    };
    const webhook = await prisma.webhook.findFirst({
      where,
      select: { webhookUrl: true },
    });

    if (!webhook) {
      return Response.json({ message: 'Subscription not found' }, { status: 404 });
    }

    assertWebhookDestination({ teamId: actor.teamId, url: webhook.webhookUrl, action: 'edit' });
    const deleted = await prisma.webhook.delete({
      where: { ...where, webhookUrl: webhook.webhookUrl },
      select: { id: true },
    });

    return Response.json(deleted);
  } catch (err) {
    return zapierError(err);
  }
};
