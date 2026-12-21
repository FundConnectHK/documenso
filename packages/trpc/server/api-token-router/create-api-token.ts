import { AppError, AppErrorCode } from '@documenso/lib/errors/app-error';
import { createApiToken } from '@documenso/lib/server-only/public-api/create-api-token';

import { integrationProcedure } from '../integration-procedure';
import {
  ZCreateApiTokenRequestSchema,
  ZCreateApiTokenResponseSchema,
} from './create-api-token.types';

export const createApiTokenRoute = integrationProcedure
  .input(ZCreateApiTokenRequestSchema)
  .output(ZCreateApiTokenResponseSchema)
  .mutation(async ({ input, ctx }) => {
    const { tokenName, teamId, expirationDate } = input;

    if (teamId !== ctx.teamId) {
      throw new AppError(AppErrorCode.UNAUTHORIZED, { statusCode: 403 });
    }

    ctx.logger.info({
      input: {
        teamId,
      },
    });

    return await createApiToken({
      userId: ctx.user.id,
      teamId,
      tokenName,
      expiresIn: expirationDate,
    });
  });
