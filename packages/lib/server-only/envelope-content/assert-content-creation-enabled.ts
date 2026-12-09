import { ENVELOPE_CONTENT_CREATION_ENABLED } from '../../constants/envelope-content-rollout';
import { AppError, AppErrorCode } from '../../errors/app-error';

export const assertContentCreationEnabled = () => {
  if (!ENVELOPE_CONTENT_CREATION_ENABLED) {
    throw new AppError(AppErrorCode.INVALID_REQUEST, {
      message: 'Creating envelope content blocks is temporarily unavailable.',
      statusCode: 409,
    });
  }
};
