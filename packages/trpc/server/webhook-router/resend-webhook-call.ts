import { AppError, AppErrorCode } from '@documenso/lib/errors/app-error';
import { getWebhookById } from '@documenso/lib/server-only/webhooks/get-webhook-by-id';
import { queueManualWebhook } from '@documenso/lib/server-only/webhooks/queue-manual-webhook';
import { prisma } from '@documenso/prisma';

import { integrationProcedure } from '../integration-procedure';
import {
  ZResendWebhookCallRequestSchema,
  ZResendWebhookCallResponseSchema,
} from './resend-webhook-call.types';

export const resendWebhookCallRoute = integrationProcedure
  .input(ZResendWebhookCallRequestSchema)
  .output(ZResendWebhookCallResponseSchema)
  .mutation(async ({ input, ctx }) => {
    const { teamId, user } = ctx;
    const { webhookId, webhookCallId } = input;
    ctx.logger.info({ input: { webhookId, webhookCallId } });

    const webhook = await getWebhookById({ id: webhookId, teamId, userId: user.id });
    const call = await prisma.webhookCall.findFirst({
      where: { id: webhookCallId, webhookId, url: webhook.webhookUrl },
      select: { event: true, requestBody: true },
    });

    if (
      !call ||
      !call.requestBody ||
      typeof call.requestBody !== 'object' ||
      !('payload' in call.requestBody)
    ) {
      throw new AppError(AppErrorCode.NOT_FOUND);
    }

    await queueManualWebhook({
      webhook,
      event: call.event,
      data: call.requestBody.payload,
      userId: user.id,
      action: 'resend',
    });
  });
