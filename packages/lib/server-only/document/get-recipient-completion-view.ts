import {
  DocumentStatus,
  EnvelopeType,
  FieldType,
  RecipientRole,
  SigningStatus,
} from '@prisma/client';

import { prisma } from '@documenso/prisma';

import { isRecipientAuthorized } from './is-recipient-authorized';
import {
  getRecipientSignedPdfAccessState,
  requiresRecipientPdfVerification,
} from './recipient-signed-pdf-access';

export const getRecipientCompletionView = async ({
  token,
  userId,
}: {
  token: string;
  userId?: number;
}) => {
  const recipient = await prisma.recipient.findFirst({
    where: { token, envelope: { type: EnvelopeType.DOCUMENT } },
    select: {
      id: true,
      envelopeId: true,
      name: true,
      email: true,
      signingStatus: true,
      documentDeletedAt: true,
      authOptions: true,
      envelope: {
        select: {
          user: { select: { disabled: true } },
          title: true,
          type: true,
          status: true,
          deletedAt: true,
          signingRevokedAt: true,
          authOptions: true,
          _count: {
            select: {
              recipients: {
                where: {
                  role: { not: RecipientRole.CC },
                  signingStatus: { not: SigningStatus.SIGNED },
                },
              },
            },
          },
        },
      },
    },
  });

  if (!recipient) {
    return null;
  }

  const { envelope } = recipient;
  if (envelope.status === DocumentStatus.CANCELLED || envelope.user.disabled) {
    return null;
  }
  const requiresVerification = requiresRecipientPdfVerification(envelope, recipient);
  const isDocumentAccessValid = await isRecipientAuthorized({
    type: 'ACCESS',
    documentAuthOptions: envelope.authOptions,
    recipient,
    userId,
  });

  if (!isDocumentAccessValid) {
    return {
      isDocumentAccessValid,
      recipientEmail: requiresVerification ? undefined : recipient.email,
    } as const;
  }

  const signedPdfAccess = getRecipientSignedPdfAccessState(envelope, recipient);
  const unavailable = Boolean(
    envelope.deletedAt || envelope.signingRevokedAt || recipient.documentDeletedAt,
  );
  const waitingForSeal =
    envelope.status === DocumentStatus.PENDING &&
    recipient.signingStatus === SigningStatus.SIGNED &&
    envelope._count.recipients === 0;
  const status = unavailable
    ? 'unavailable'
    : envelope.status === DocumentStatus.REJECTED
      ? 'rejected'
      : envelope.status === DocumentStatus.COMPLETED
        ? 'completed'
        : waitingForSeal
          ? 'sealing'
          : recipient.signingStatus === SigningStatus.SIGNED
            ? 'signed'
            : 'pending';

  // ACCESS alone intentionally doesn't verify one-time codes. Keep both the PDF
  // metadata and the recipient's identity/signature out of the completion response.
  if (unavailable || requiresVerification) {
    return { isDocumentAccessValid, signedPdfAccess, status, details: null, files: [] } as const;
  }

  const [nameField, signature, items] = await Promise.all([
    recipient.name
      ? null
      : prisma.field.findFirst({
          where: { recipientId: recipient.id, type: FieldType.NAME },
          select: { customText: true },
        }),
    prisma.signature.findFirst({
      where: { field: { recipientId: recipient.id } },
      orderBy: [
        { field: { page: 'asc' } },
        { field: { positionY: 'asc' } },
        { field: { positionX: 'asc' } },
      ],
      select: { signatureImageAsBase64: true, typedSignature: true },
    }),
    signedPdfAccess === 'downloadable'
      ? prisma.envelopeItem.findMany({
          where: { envelopeId: recipient.envelopeId },
          orderBy: { order: 'asc' },
          select: { id: true, title: true },
        })
      : [],
  ]);

  return {
    isDocumentAccessValid,
    signedPdfAccess,
    status,
    details: {
      title: envelope.title,
      recipientName: recipient.name || nameField?.customText || recipient.email,
      signature,
    },
    files: items.map(({ id, title }) => ({
      id,
      title,
      url: `/sign/${encodeURIComponent(token)}/download/${encodeURIComponent(id)}`,
    })),
  } as const;
};
