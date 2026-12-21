import { z } from 'zod';

import { AppError, AppErrorCode } from '../../errors/app-error';
import { logger } from '../../utils/logger';
import { isBypassedHost } from './assert-webhook-url';
import { isPrivateUrl } from './is-private-url';

const ZDestinations = z.record(z.string().regex(/^[1-9]\d*$/), z.array(z.string().min(1)));

type Destination = {
  teamId: number;
  url: string;
  webhookId?: string;
  action: 'create' | 'edit' | 'test' | 'resend' | 'manual' | 'automatic';
};

const readDestinations = () => {
  try {
    return ZDestinations.parse(JSON.parse(process.env.NEXT_PRIVATE_WEBHOOK_ALLOWED_URLS ?? '{}'));
  } catch {
    throw new AppError(AppErrorCode.WEBHOOK_INVALID_REQUEST, {
      message: 'Invalid webhook destination configuration.',
      statusCode: 503,
    });
  }
};

export const assertWebhookDestination = ({ teamId, url, webhookId, action }: Destination) => {
  const parsed = URL.parse(url);
  const mode = process.env.NEXT_PRIVATE_WEBHOOK_POLICY_MODE;
  const compatibleDelivery = action === 'automatic' && (mode === undefined || mode === 'audit');

  if (
    parsed &&
    !parsed.username &&
    !parsed.password &&
    !/[\s\\#*]/.test(url) &&
    Number.isSafeInteger(teamId) &&
    teamId > 0
  ) {
    const internal = isBypassedHost(url);
    const https = parsed.protocol === 'https:' && url.startsWith('https://');
    if (https && !isPrivateUrl(url) && readDestinations()[String(teamId)]?.includes(url)) {
      return { requirePublicResolution: action !== 'automatic' || mode !== 'audit' };
    }

    // An existing automatic callback does not require a new allowlist by default.
    if (
      compatibleDelivery &&
      ((https && !isPrivateUrl(url)) || (internal && parsed.protocol === 'http:'))
    ) {
      logger.warn({ msg: 'Unlisted automatic webhook destination', teamId, webhookId });
      return { requirePublicResolution: mode !== 'audit' && !internal };
    }
  }

  logger.warn({ msg: 'Webhook destination denied', teamId, webhookId, action });
  throw new AppError(AppErrorCode.WEBHOOK_INVALID_REQUEST, {
    message: 'Select an approved HTTPS webhook URL for this team.',
    statusCode: 403,
  });
};
