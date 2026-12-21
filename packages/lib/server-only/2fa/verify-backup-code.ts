import type { Prisma, User } from '@prisma/client';

import { DOCUMENSO_ENCRYPTION_KEY } from '../../constants/crypto';
import { AppError } from '../../errors/app-error';
import { symmetricEncrypt } from '../../universal/crypto';
import { getBackupCodes } from './get-backup-code';

type VerifyBackupCodeParams = {
  user: Pick<User, 'id' | 'twoFactorEnabled' | 'twoFactorBackupCodes'>;
  backupCode: string;
};

// Pre-check only. Successful operations must consume the code in their own transaction.
export const verifyBackupCode = ({ user, backupCode }: VerifyBackupCodeParams) => {
  const userBackupCodes = getBackupCodes({ user });

  if (!userBackupCodes) {
    throw new Error('User has no backup codes');
  }

  return userBackupCodes.includes(backupCode);
};

export const consumeBackupCode = async (
  tx: Prisma.TransactionClient,
  userId: number,
  backupCode: string,
) => {
  // Read the latest list under a lock shared by login, recovery and account disablement.
  const [user] = await tx.$queryRaw<Array<VerifyBackupCodeParams['user']>>`
    SELECT "id", "twoFactorEnabled", "twoFactorBackupCodes" FROM "User"
    WHERE "id" = ${userId} AND "disabled" = false AND "twoFactorEnabled" = true
    FOR UPDATE
  `;

  if (!user?.twoFactorBackupCodes) {
    return null;
  }

  const codes = getBackupCodes({ user });
  if (!codes?.includes(backupCode)) {
    return null;
  }

  if (!DOCUMENSO_ENCRYPTION_KEY) {
    throw new AppError('MISSING_ENCRYPTION_KEY');
  }

  const remaining = codes.filter((code) => code !== backupCode);
  await tx.user.update({
    where: { id: userId },
    data: {
      twoFactorBackupCodes: symmetricEncrypt({
        key: DOCUMENSO_ENCRYPTION_KEY,
        data: JSON.stringify(remaining),
      }),
    },
    select: { id: true },
  });

  return remaining;
};
