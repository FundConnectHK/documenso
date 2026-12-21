import type { User } from '@prisma/client';

import { prisma } from '@documenso/prisma';

import { AppError } from '../../errors/app-error';
import { getBackupCodes } from './get-backup-code';
import { validateTwoFactorAuthentication } from './validate-2fa';
import { consumeBackupCode } from './verify-backup-code';

type ViewBackupCodesOptions = {
  user: Pick<
    User,
    'id' | 'email' | 'twoFactorEnabled' | 'twoFactorSecret' | 'twoFactorBackupCodes'
  >;
  token: string;
};

export const viewBackupCodes = async ({ token, user }: ViewBackupCodesOptions) => {
  const isTotp = await validateTwoFactorAuthentication({ totpCode: token, user });

  if (!isTotp) {
    const remaining = await prisma.$transaction(async (tx) =>
      consumeBackupCode(tx, user.id, token),
    );
    if (!remaining) {
      throw new AppError('INCORRECT_TWO_FACTOR_CODE');
    }

    return remaining;
  }

  const backupCodes = getBackupCodes({ user });

  if (!backupCodes) {
    throw new AppError('MISSING_BACKUP_CODE');
  }

  return backupCodes;
};
