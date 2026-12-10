import { EnvelopeType } from '@prisma/client';
import { P, match } from 'ts-pattern';

import { prisma } from '@documenso/prisma';

import { AppError, AppErrorCode } from '../../errors/app-error';
import { alphaid } from '../../universal/id';
import { unsafeBuildEnvelopeIdQuery } from '../../utils/envelope';

export type CreateSharingIdOptions =
  | {
      documentId: number;
      token: string;
    }
  | {
      documentId: number;
      userId: number;
    };

export const createOrGetShareLink = async ({ documentId, ...options }: CreateSharingIdOptions) => {
  const document = unsafeBuildEnvelopeIdQuery(
    { type: 'documentId', id: documentId },
    EnvelopeType.DOCUMENT,
  );
  const participant = await match(options)
    .with({ token: P.string }, async ({ token }) =>
      prisma.recipient.findFirst({
        where: { token, envelope: document },
        select: { envelopeId: true, email: true },
      }),
    )
    .with({ userId: P.number }, async ({ userId }) => {
      const user = await prisma.user.findFirst({
        where: { id: userId, disabled: false },
        select: { email: true, emailVerified: true },
      });

      if (!user) {
        return null;
      }

      // Apply the participant check in the lookup so both denial cases take the same path.
      const envelope = await prisma.envelope.findFirst({
        where: {
          ...document,
          OR: [
            { userId },
            ...(user.emailVerified ? [{ recipients: { some: { email: user.email } } }] : []),
          ],
        },
        select: { id: true },
      });

      return envelope && { envelopeId: envelope.id, email: user.email };
    })
    .exhaustive();

  if (!participant) {
    throw new AppError(AppErrorCode.NOT_FOUND);
  }

  const { envelopeId, email } = participant;
  return await prisma.documentShareLink.upsert({
    where: { envelopeId_email: { envelopeId, email } },
    create: { envelopeId, email, slug: alphaid(14) },
    update: {},
  });
};
