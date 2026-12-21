import { WebhookTriggerEvents } from '@prisma/client';

import { generateSampleWebhookPayload } from '../trigger/generate-sample-data';
import { authoriseZapierWebhook, zapierError } from './authorise-webhook';

export const listDocumentsHandler = async (req: Request) => {
  try {
    await authoriseZapierWebhook(req);
    // Zapier's sample picker needs the event shape, never a live contract or signing link.
    return Response.json([
      generateSampleWebhookPayload(
        WebhookTriggerEvents.DOCUMENT_CREATED,
        'https://example.invalid/',
      ),
    ]);
  } catch (err) {
    return zapierError(err);
  }
};
