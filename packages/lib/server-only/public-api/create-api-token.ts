import { z } from 'zod';

import { prisma } from '@documenso/prisma';

import {
  API_TOKEN_EXPIRATIONS,
  API_TOKEN_LIFETIME_DAYS,
} from '../../constants/api-token-expiration';
import { ONE_DAY } from '../../constants/time';
import { AppError, AppErrorCode } from '../../errors/app-error';
import { alphaid } from '../../universal/id';
import { hashString } from '../auth/hash';
import { assertIntegrationAdmin } from './integration-access';

type CreateApiTokenInput = {
  userId: number;
  teamId: number;
  tokenName: string;
  expiresIn: string | null;
};

export const createApiToken = async ({
  userId,
  teamId,
  tokenName,
  expiresIn,
}: CreateApiTokenInput) => {
  await assertIntegrationAdmin({ teamId, userId });

  const lifetime = z.enum(API_TOKEN_EXPIRATIONS).safeParse(expiresIn);

  if (!lifetime.success) {
    throw new AppError(AppErrorCode.INVALID_REQUEST, {
      message: 'Choose a token lifetime of 1, 7, 30 or 90 days.',
    });
  }

  const apiToken = `api_${alphaid(16)}`;
  const expires = new Date(Date.now() + API_TOKEN_LIFETIME_DAYS[lifetime.data] * ONE_DAY);

  const storedToken = await prisma.apiToken.create({
    data: {
      name: tokenName,
      token: hashString(apiToken),
      expires,
      userId,
      teamId,
    },
    select: { id: true },
  });

  return { id: storedToken.id, token: apiToken };
};
