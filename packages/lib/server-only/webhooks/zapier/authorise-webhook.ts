import { AppError, AppErrorCode } from '../../../errors/app-error';
import { assertIntegrationAdmin, isZapierToken } from '../../public-api/integration-access';
import { validateApiToken } from './validateApiToken';

export const authoriseZapierWebhook = async (req: Request) => {
  const authorization = req.headers.get('authorization');
  const token = authorization ? await validateApiToken({ authorization }).catch(() => null) : null;

  if (
    !token ||
    !token.userId ||
    token.userId !== token.user.id ||
    !isZapierToken(token.id) ||
    token.user.disabled ||
    token.team.organisation.owner.disabled
  ) {
    throw new AppError(AppErrorCode.UNAUTHORIZED, { statusCode: 403 });
  }

  const actor = { userId: token.userId, teamId: token.teamId };
  await assertIntegrationAdmin(actor);
  return actor;
};

export const zapierError = (error: unknown) => {
  if (error instanceof AppError) {
    return Response.json(
      { message: 'Webhook operation denied' },
      { status: error.statusCode ?? 400 },
    );
  }

  if (error instanceof SyntaxError) {
    return Response.json({ message: 'Invalid request' }, { status: 400 });
  }

  return Response.json({ message: 'Webhook operation failed' }, { status: 500 });
};
