import { fetchWithTimeout } from '../../utils/timeout';
import { assertNotPrivateUrl } from './assert-webhook-url';
import { assertWebhookDestination } from './webhook-destination';

const WEBHOOK_TIMEOUT_MS = 10_000;

export type WebhookCallResult = {
  success: boolean;
  responseCode: number;
};

export const executeWebhookCall = async (options: {
  teamId: number;
  webhookId: string;
  action: 'automatic' | 'manual';
  url: string;
  body: unknown;
  secret: string | null;
}): Promise<WebhookCallResult> => {
  const { url, body, secret } = options;

  try {
    const resolution = assertWebhookDestination(options);
    await assertNotPrivateUrl(url, resolution);

    const response = await fetchWithTimeout(url, {
      method: 'POST',
      body: JSON.stringify(body),
      redirect: 'manual',
      timeoutMs: WEBHOOK_TIMEOUT_MS,
      headers: {
        'Content-Type': 'application/json',
        'X-Documenso-Secret': secret ?? '',
      },
    });

    // Never retain untrusted response bodies, cookies, or error messages.
    await response.body?.cancel().catch(() => undefined);
    return { success: response.ok, responseCode: response.status };
  } catch {
    return { success: false, responseCode: 0 };
  }
};
