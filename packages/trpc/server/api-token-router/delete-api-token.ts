import { AppError, AppErrorCode } from '@documenso/lib/errors/app-error';
import { deleteTokenById } from '@documenso/lib/server-only/public-api/delete-api-token-by-id';

import { integrationProcedure } from '../integration-procedure';
import {
  ZDeleteApiTokenRequestSchema,
  ZDeleteApiTokenResponseSchema,
} from './delete-api-token.types';

export const deleteApiTokenRoute = integrationProcedure
  .input(ZDeleteApiTokenRequestSchema)
  .output(ZDeleteApiTokenResponseSchema)
  .mutation(async ({ input, ctx }) => {
    const { id, teamId } = input;

    if (teamId !== ctx.teamId) {
      throw new AppError(AppErrorCode.UNAUTHORIZED, { statusCode: 403 });
    }

    ctx.logger.info({
      input: {
        id,
        teamId,
      },
    });

    await deleteTokenById({
      id,
      teamId,
      userId: ctx.user.id,
    });
  });
