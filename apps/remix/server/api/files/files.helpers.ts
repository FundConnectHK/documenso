import {
  type DocumentDataType,
  DocumentStatus,
  type Envelope,
  type Prisma,
  type Recipient,
} from '@prisma/client';
import { EnvelopeType as EnvelopeTypeEnum, TemplateType as TemplateTypeEnum } from '@prisma/client';
import contentDisposition from 'content-disposition';
import { type Context } from 'hono';

import { getOptionalSession } from '@documenso/auth/server/lib/utils/get-session';
import { isRecipientAuthorized } from '@documenso/lib/server-only/document/is-recipient-authorized';
import { getRecipientSignedPdfAccessState } from '@documenso/lib/server-only/document/recipient-signed-pdf-access';
import { verifyEmbeddingPresignToken } from '@documenso/lib/server-only/embedding-presign/verify-embedding-presign-token';
import { getEnvelopeWhereInput } from '@documenso/lib/server-only/envelope/get-envelope-by-id';
import { getTeams } from '@documenso/lib/server-only/team/get-teams';
import { sha256 } from '@documenso/lib/universal/crypto';
import { getFileServerSide } from '@documenso/lib/universal/upload/get-file.server';
import {
  mapSecondaryIdToDocumentId,
  mapSecondaryIdToTemplateId,
} from '@documenso/lib/utils/envelope';
import { canAccessTeamDocument } from '@documenso/lib/utils/teams';
import { prisma } from '@documenso/prisma';

import type { HonoEnv } from '../../router';

type HandleEnvelopeItemFileRequestOptions = {
  title: string;
  status: DocumentStatus;
  documentData: {
    type: DocumentDataType;
    data: string;
    initialData: string;
  };
  version: 'signed' | 'original';
  isDownload: boolean;
  context: Context<HonoEnv>;
};

/**
 * Helper function to handle envelope item file requests (both view and download)
 */
export const handleEnvelopeItemFileRequest = async ({
  title,
  status,
  documentData,
  version,
  isDownload,
  context: c,
}: HandleEnvelopeItemFileRequestOptions) => {
  const documentDataToUse = version === 'signed' ? documentData.data : documentData.initialData;

  const etag = Buffer.from(sha256(documentDataToUse)).toString('hex');

  if (c.req.header('If-None-Match') === etag && !isDownload) {
    return c.body(null, 304);
  }

  const file = await getFileServerSide({
    type: documentData.type,
    data: documentDataToUse,
  }).catch((error) => {
    console.error(error);

    return null;
  });

  if (!file) {
    return c.json({ error: 'File not found' }, 404);
  }

  c.header('Content-Type', 'application/pdf');
  c.header('ETag', etag);

  if (!isDownload) {
    c.header(
      'Cache-Control',
      status === DocumentStatus.COMPLETED
        ? 'private, no-store'
        : 'private, max-age=0, must-revalidate',
    );
  }

  if (isDownload) {
    // Generate filename following the pattern from envelope-download-dialog.tsx
    const baseTitle = title.replace(/\.pdf$/, '');
    const suffix = version === 'signed' ? '_signed.pdf' : '.pdf';
    const filename = `${baseTitle}${suffix}`;

    c.header('Content-Disposition', contentDisposition(filename));

    // For downloads, prevent caching to ensure fresh data
    c.header('Cache-Control', 'no-cache, no-store, must-revalidate');
    c.header('Pragma', 'no-cache');
    c.header('Expires', '0');
  }

  return c.body(file);
};

export const envelopeFileAccessSelection = {
  id: true,
  secondaryId: true,
  teamId: true,
  type: true,
  status: true,
  templateType: true,
  visibility: true,
  deletedAt: true,
  signingRevokedAt: true,
  team: { select: { organisationId: true } },
} satisfies Prisma.EnvelopeSelect;

export const getWorkspaceFileIdentity = async (
  context: Context<HonoEnv>,
  presignToken?: string,
) => {
  if (presignToken) {
    const verified = await verifyEmbeddingPresignToken({ token: presignToken }).catch(() => null);
    return verified
      ? { userId: verified.userId, teamId: verified.teamId, scope: verified.scope }
      : null;
  }

  const { user } = await getOptionalSession(context);
  return user ? { userId: user.id } : null;
};

type FileAccessEnvelope = Prisma.EnvelopeGetPayload<{ select: typeof envelopeFileAccessSelection }>;
type WorkspaceFileIdentity = { userId: number; teamId?: number; scope?: string };

export const canAccessWorkspaceEnvelopeFile = async (
  identity: WorkspaceFileIdentity,
  envelope: FileAccessEnvelope,
) => {
  if (envelope.deletedAt || envelope.signingRevokedAt || envelope.status === DocumentStatus.CANCELLED) {
    return false;
  }

  const { userId, teamId, scope } = identity;

  if (scope && scope !== `envelopeId:${envelope.id}`) {
    const legacyScope =
      envelope.type === EnvelopeTypeEnum.DOCUMENT
        ? `documentId:${mapSecondaryIdToDocumentId(envelope.secondaryId)}`
        : `templateId:${mapSecondaryIdToTemplateId(envelope.secondaryId)}`;

    if (scope !== legacyScope) {
      return false;
    }
  }

  if (teamId === undefined || teamId === envelope.teamId) {
    const access = await getEnvelopeWhereInput({
      id: { type: 'envelopeId', id: envelope.id },
      userId,
      teamId: envelope.teamId,
      type: envelope.type,
    }).catch(() => null);

    if (access && (await prisma.envelope.count({ where: access.envelopeWhereInput })) > 0) {
      return true;
    }
  }

  if (
    envelope.type !== EnvelopeTypeEnum.TEMPLATE ||
    envelope.templateType !== TemplateTypeEnum.ORGANISATION
  ) {
    return false;
  }

  const teams = await getTeams({ userId, teamId });

  return teams.some(
    (team) =>
      team.organisationId === envelope.team.organisationId &&
      canAccessTeamDocument(team.currentTeamRole, envelope.visibility),
  );
};

type TokenEnvelope = Pick<
  Envelope,
  'type' | 'status' | 'deletedAt' | 'signingRevokedAt' | 'qrToken' | 'authOptions'
> & {
  recipients: Pick<
    Recipient,
    'token' | 'email' | 'envelopeId' | 'authOptions' | 'documentDeletedAt'
  >[];
};

export const canAccessTokenEnvelopePdf = async ({
  context,
  envelope,
  token,
  requireCompleted = false,
}: {
  context: Context<HonoEnv>;
  envelope: TokenEnvelope;
  token: string;
  requireCompleted?: boolean;
}) => {
  if (envelope.deletedAt || envelope.signingRevokedAt || envelope.status === DocumentStatus.CANCELLED) {
    return false;
  }

  if (token.startsWith('qr_')) {
    // Certificate QR codes are an explicit share link for an already sealed document.
    return envelope.qrToken === token && envelope.status === DocumentStatus.COMPLETED;
  }

  const recipient = envelope.recipients.find((candidate) => candidate.token === token);

  if (!recipient || recipient.documentDeletedAt) {
    return false;
  }

  if (
    (requireCompleted || envelope.status === DocumentStatus.COMPLETED) &&
    getRecipientSignedPdfAccessState(envelope, recipient) !== 'downloadable'
  ) {
    return false;
  }

  const { user } = await getOptionalSession(context);

  return await isRecipientAuthorized({
    type: 'ACCESS',
    documentAuthOptions: envelope.authOptions,
    recipient,
    userId: user?.id,
  });
};
