import { getOptionalNonEmbedSession } from '@documenso/auth/server/lib/session/embed-session-restrictions';
import { AppError, AppErrorCode } from '@documenso/lib/errors/app-error';
import { verifyEmbeddingPresignToken } from '@documenso/lib/server-only/embedding-presign/verify-embedding-presign-token';
import { generatePartialSignedPdf } from '@documenso/lib/server-only/pdf/generate-partial-signed-pdf';
import { getTeamById } from '@documenso/lib/server-only/team/get-team';
import { getOptionalSession } from '@documenso/auth/server/lib/utils/get-session';
import { isRecipientAuthorized } from '@documenso/lib/server-only/document/is-recipient-authorized';
import { getRecipientSignedPdfAccessState } from '@documenso/lib/server-only/document/recipient-signed-pdf-access';
import { getEnvelopeWhereInput } from '@documenso/lib/server-only/envelope/get-envelope-by-id';
import { getTeams } from '@documenso/lib/server-only/team/get-teams';
import type { Envelope, Prisma, Recipient } from '@prisma/client';
import { sha256 } from '@documenso/lib/universal/crypto';
import { getFileServerSide } from '@documenso/lib/universal/upload/get-file.server';
import { mapSecondaryIdToDocumentId, mapSecondaryIdToTemplateId } from '@documenso/lib/utils/envelope';
import { canAccessTeamDocument } from '@documenso/lib/utils/teams';
import { prisma } from '@documenso/prisma';
import {
  type DocumentDataType,
  DocumentStatus,
  type EnvelopeType,
  EnvelopeType as EnvelopeTypeEnum,
  type RecipientRole,
  type SigningStatus,
  type TemplateType,
  TemplateType as TemplateTypeEnum,
} from '@prisma/client';
import contentDisposition from 'content-disposition';
import type { Context } from 'hono';
import { match } from 'ts-pattern';

import type { HonoEnv } from '../../router';

type DocumentDataInput = {
  type: DocumentDataType;
  data: string;
  initialData: string;
};

export const resolveFileUploadUserId = async (c: Context<HonoEnv>): Promise<number | null> => {
  const session = await getOptionalNonEmbedSession(c);

  if (session.user?.id) {
    return session.user.id;
  }

  const authorizationHeader = c.req.header('authorization');

  const [bearerToken] = (authorizationHeader || '').split('Bearer ').filter((part) => part.length > 0);

  const queryToken = c.req.query('token');
  const presignToken = bearerToken || queryToken;

  if (!presignToken) {
    return null;
  }

  const verifiedToken = await verifyEmbeddingPresignToken({ token: presignToken }).catch(() => undefined);

  return verifiedToken?.userId ?? null;
};

type EnvelopeForPendingDownload = {
  id: string;
  status: DocumentStatus;
  internalVersion: number;
  recipients: Array<{
    role: RecipientRole;
    signingStatus: SigningStatus;
  }>;
};

/**
 * Options shape varies by `version`:
 * - `signed` / `original`: serves stored bytes; only needs envelope `status` for cache headers.
 * - `pending`: generates a fresh PDF with currently-inserted fields burned in; needs the
 *   full envelope (id, status, internalVersion, recipients) plus envelopeItemId to query fields.
 */
type HandleEnvelopeItemFileRequestOptions = {
  title: string;
  documentData: DocumentDataInput;
  isDownload: boolean;
  context: Context<HonoEnv>;
} & (
  | {
      version: 'signed' | 'original';
      status: DocumentStatus;
    }
  | {
      version: 'pending';
      envelopeItemId: string;
      envelope: EnvelopeForPendingDownload;
    }
);

/**
 * Single entry point for envelope item file requests (view and download).
 *
 * Dispatches on `version`:
 * - `signed` / `original`: returns the stored PDF bytes as-is.
 * - `pending`: generates an on-demand PDF with all currently-inserted fields burned in.
 */
export const handleEnvelopeItemFileRequest = async (options: HandleEnvelopeItemFileRequestOptions) => {
  if (options.version === 'pending') {
    return handlePendingFileRequest(options);
  }

  return handleStaticFileRequest(options);
};

type StaticFileRequestOptions = Extract<HandleEnvelopeItemFileRequestOptions, { version: 'signed' | 'original' }>;

const handleStaticFileRequest = async ({
  title,
  status,
  documentData,
  version,
  isDownload,
  context: c,
}: StaticFileRequestOptions) => {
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
      status === DocumentStatus.COMPLETED ? 'private, no-store' : 'private, max-age=0, must-revalidate',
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

type PendingFileRequestOptions = Extract<HandleEnvelopeItemFileRequestOptions, { version: 'pending' }>;

const handlePendingFileRequest = async ({
  title,
  envelopeItemId,
  envelope,
  documentData,
  context: c,
}: PendingFileRequestOptions) => {
  if (envelope.status !== DocumentStatus.PENDING) {
    const errorCode = match(envelope.status)
      .with(DocumentStatus.DRAFT, () => AppErrorCode.ENVELOPE_DRAFT)
      .with(DocumentStatus.COMPLETED, () => AppErrorCode.ENVELOPE_COMPLETED)
      .with(DocumentStatus.REJECTED, () => AppErrorCode.ENVELOPE_REJECTED)
      .otherwise(() => AppErrorCode.INVALID_REQUEST);

    throw new AppError(errorCode, {
      message: `Envelope ${envelope.id} must be pending to download a partially signed PDF`,
      statusCode: 400,
    });
  }

  if (envelope.internalVersion !== 2) {
    throw new AppError(AppErrorCode.ENVELOPE_LEGACY, {
      message: `Envelope ${envelope.id} is a legacy envelope and does not support partially signed PDF downloads`,
      statusCode: 400,
    });
  }

  const fields = await prisma.field.findMany({
    where: {
      envelopeItemId,
      inserted: true,
    },
    include: {
      signature: true,
    },
    orderBy: {
      id: 'asc',
    },
  });

  const etag = Buffer.from(
    sha256(
      JSON.stringify({
        envelopeStatus: envelope.status,
        fields: fields.map((field) => ({
          id: field.id,
          customText: field.customText,
          signatureId: field.signature?.id ?? null,
          signatureCreated: field.signature?.created ?? null,
        })),
      }),
    ),
  ).toString('hex');

  if (c.req.header('If-None-Match') === etag) {
    c.header('ETag', etag);
    c.header('Cache-Control', 'no-store, private');

    return c.body(null, 304);
  }

  const file = await getFileServerSide({
    type: documentData.type,
    data: documentData.initialData,
  }).catch((error) => {
    console.error(error);

    return null;
  });

  if (!file) {
    return c.json({ error: 'File not found' }, 404);
  }

  const contents = await prisma.envelopeContent.findMany({
    where: {
      envelopeItemId,
    },
  });

  const pdf = await generatePartialSignedPdf({
    pdfData: file,
    fields,
    contents,
  });

  c.get('logger').info({
    source: 'pendingPdfDownload',
    envelopeId: envelope.id,
    envelopeItemId,
    insertedFieldCount: fields.length,
    etag,
  });

  c.header('Content-Type', 'application/pdf');
  c.header('Cache-Control', 'no-store, private');
  c.header('ETag', etag);

  const baseTitle = title.replace(/\.pdf$/i, '');
  const filename = `${baseTitle}_pending.pdf`;

  c.header('Content-Disposition', contentDisposition(filename));

  return c.body(pdf);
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

export const getWorkspaceFileIdentity = async (context: Context<HonoEnv>, presignToken?: string) => {
  if (presignToken) {
    const verified = await verifyEmbeddingPresignToken({ token: presignToken }).catch(() => null);
    return verified ? { userId: verified.userId, teamId: verified.teamId, scope: verified.scope } : null;
  }

  const { user } = await getOptionalNonEmbedSession(context);
  return user ? { userId: user.id } : null;
};

type FileAccessEnvelope = Prisma.EnvelopeGetPayload<{ select: typeof envelopeFileAccessSelection }>;
type WorkspaceFileIdentity = { userId: number; teamId?: number; scope?: string };

export const canAccessWorkspaceEnvelopeFile = async (identity: WorkspaceFileIdentity, envelope: FileAccessEnvelope) => {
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

  if (envelope.type !== EnvelopeTypeEnum.TEMPLATE || envelope.templateType !== TemplateTypeEnum.ORGANISATION) {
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
  recipients: Pick<Recipient, 'token' | 'email' | 'envelopeId' | 'authOptions' | 'documentDeletedAt'>[];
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
