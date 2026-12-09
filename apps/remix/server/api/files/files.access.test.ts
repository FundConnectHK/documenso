import { RouterContextProvider } from 'react-router';
import { Hono } from 'hono';
import pino from 'pino';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { loader as downloadRecipientFile } from '../../../app/routes/_recipient+/sign.$token+/download.$itemId';
import type { HonoEnv } from '../../router';
import { downloadRoute } from '../download/download';
import { filesRoute } from './files';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getRecipientDocument: vi.fn(),
  isRecipientAuthorized: vi.fn(),
  file: vi.fn(),
  findEnvelope: vi.fn(),
  countVisibleEnvelopes: vi.fn(),
  findEnvelopeItem: vi.fn(),
  getEnvelopeWhereInput: vi.fn(),
  getApiTokenByToken: vi.fn(),
  getTeams: vi.fn(),
  verifyEmbeddingPresignToken: vi.fn(),
}));

vi.mock('@documenso/auth/server/lib/utils/get-session', () => ({
  getOptionalSession: mocks.getSession,
}));
vi.mock('@documenso/lib/server-only/document/get-document-by-token', () => ({
  getDocumentAndSenderByToken: mocks.getRecipientDocument,
}));
vi.mock('@documenso/lib/server-only/document/is-recipient-authorized', () => ({
  isRecipientAuthorized: mocks.isRecipientAuthorized,
}));
vi.mock('@documenso/lib/server-only/envelope/get-envelope-by-id', () => ({
  getEnvelopeWhereInput: mocks.getEnvelopeWhereInput,
  getEnvelopeById: mocks.findEnvelope,
}));
vi.mock('@documenso/lib/server-only/public-api/get-api-token-by-token', () => ({
  getApiTokenByToken: mocks.getApiTokenByToken,
}));
vi.mock('@documenso/lib/server-only/embedding-presign/verify-embedding-presign-token', () => ({
  verifyEmbeddingPresignToken: mocks.verifyEmbeddingPresignToken,
}));
vi.mock('@documenso/lib/server-only/team/get-team', () => ({ getTeamById: vi.fn() }));
vi.mock('@documenso/lib/server-only/team/get-teams', () => ({ getTeams: mocks.getTeams }));
vi.mock('@documenso/lib/universal/upload/get-file.server', () => ({
  getFileServerSide: mocks.file,
}));
vi.mock('@documenso/lib/universal/upload/put-file.server', () => ({
  putNormalizedPdfFileServerSide: vi.fn(),
}));
vi.mock('@documenso/lib/universal/upload/server-actions', () => ({
  getPresignPostUrl: vi.fn(),
}));
vi.mock('@documenso/prisma', () => ({
  prisma: {
    envelope: { findFirst: mocks.findEnvelope, count: mocks.countVisibleEnvelopes },
    envelopeItem: { findUnique: mocks.findEnvelopeItem, findFirst: mocks.findEnvelopeItem },
  },
}));

const item = {
  id: 'item_1',
  title: 'Appointment.pdf',
  documentData: { type: 'BYTES', data: 'sealed-document', initialData: 'initial-document' },
};
const recipient = {
  token: 'test-recipient',
  email: 'recipient@example.test',
  documentDeletedAt: null,
  authOptions: { accessAuth: [], actionAuth: [] },
};
const envelope = {
  id: 'envelope_1',
  secondaryId: 'document_1',
  teamId: 1,
  team: { organisationId: 'organisation_fixture' },
  type: 'DOCUMENT',
  templateType: 'PRIVATE',
  visibility: 'ADMIN',
  status: 'COMPLETED',
  deletedAt: null,
  signingRevokedAt: null,
  authOptions: { globalAccessAuth: [], globalActionAuth: [] },
  recipients: [recipient],
  envelopeItems: [item],
};
const twoFactorEnvelope = {
  ...envelope,
  authOptions: { globalAccessAuth: ['TWO_FACTOR_AUTH'], globalActionAuth: [] },
};
const workspacePath = '/envelope/envelope_1/envelopeItem/item_1/download/signed';
const workspacePreviewPaths = [
  '/envelope/envelope_1/envelopeItem/item_1',
  '/envelope/envelope_1/envelopeItem/item_1/dataId/data_1/current/item.pdf',
];
const resourceRequest = async (itemId: string) => {
  const url = new URL(`http://localhost/sign/test-recipient/download/${itemId}`);
  return await downloadRecipientFile({
    url,
    params: { token: recipient.token, itemId },
    request: new Request(url),
    context: new RouterContextProvider(),
    pattern: '/sign/:token/download/:itemId',
  });
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.getSession.mockResolvedValue({ user: null });
  mocks.getRecipientDocument.mockResolvedValue(envelope);
  mocks.isRecipientAuthorized.mockResolvedValue(true);
  mocks.file.mockResolvedValue(new TextEncoder().encode('%PDF-fixture'));
  mocks.findEnvelope.mockResolvedValue(envelope);
  mocks.findEnvelopeItem.mockResolvedValue({ ...item, envelope });
  mocks.getEnvelopeWhereInput.mockResolvedValue({ envelopeWhereInput: { id: envelope.id } });
});

describe('signed PDF access', () => {
  it('allows a complete recipient download without 2FA and does not cache the file', async () => {
    const response = await resourceRequest(item.id);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/pdf');
    expect(response.headers.get('content-disposition')).toContain('Appointment_signed.pdf');
    expect(response.headers.get('cache-control')).toContain('no-store');
  });

  it('requires valid access authorization and a file belonging to the recipient envelope', async () => {
    mocks.getRecipientDocument.mockRejectedValueOnce(new Error('Unauthorized'));
    await expect(resourceRequest(item.id)).rejects.toMatchObject({ status: 404 });
    await expect(resourceRequest('other-item')).rejects.toMatchObject({ status: 404 });
    expect(mocks.file).not.toHaveBeenCalled();
  });

  it('requires 2FA even when the caller would otherwise pass the ACCESS check', async () => {
    mocks.getSession.mockResolvedValue({ user: { id: 2 } });
    mocks.getRecipientDocument.mockResolvedValue(twoFactorEnvelope);
    mocks.findEnvelopeItem.mockResolvedValue({ ...item, envelope: twoFactorEnvelope });

    await expect(resourceRequest(item.id)).rejects.toMatchObject({ status: 404 });
    const legacyResponse = await filesRoute.request(
      '/token/test-recipient/envelopeItem/item_1/download/signed',
    );
    const previewResponse = await filesRoute.request(
      '/token/test-recipient/envelope/envelope_1/envelopeItem/item_1/dataId/data_1/current/item.pdf',
    );

    expect(legacyResponse.status).toBe(404);
    expect(previewResponse.status).toBe(404);
    expect(mocks.file).not.toHaveBeenCalled();
  });

  it.each([
    { status: 'PENDING' },
    { deletedAt: new Date() },
    { signingRevokedAt: new Date() },
    { recipients: [{ ...recipient, documentDeletedAt: new Date() }] },
  ])('rejects an unavailable completed-file state %o', async (changes) => {
    mocks.getRecipientDocument.mockResolvedValue({ ...envelope, ...changes });
    await expect(resourceRequest(item.id)).rejects.toMatchObject({ status: 404 });
    expect(mocks.file).not.toHaveBeenCalled();
  });

  it('denies the workspace download to anonymous visitors and sessions lacking visibility', async () => {
    const anonymous = await filesRoute.request(workspacePath);
    expect(anonymous.status).toBe(404);
    expect(mocks.findEnvelope).not.toHaveBeenCalled();

    mocks.getSession.mockResolvedValue({ user: { id: 2 } });
    mocks.countVisibleEnvelopes.mockResolvedValue(0);
    const outsideWorkspace = await filesRoute.request(workspacePath);
    expect(outsideWorkspace.status).toBe(404);
    expect(mocks.file).not.toHaveBeenCalled();
  });

  it('allows an authorized workspace session to request the signed attachment', async () => {
    mocks.getSession.mockResolvedValue({ user: { id: 2 } });
    mocks.countVisibleEnvelopes.mockResolvedValue(1);

    const response = await filesRoute.request(workspacePath);
    expect(response.status).toBe(200);
    expect(mocks.file).toHaveBeenCalledWith({ type: 'BYTES', data: item.documentData.data });
  });

  it.each(workspacePreviewPaths)(
    'checks envelope visibility for direct and viewer previews %s',
    async (path) => {
      mocks.getSession.mockResolvedValue({ user: { id: 2 } });
      mocks.countVisibleEnvelopes.mockResolvedValueOnce(0).mockResolvedValueOnce(1);

      expect((await filesRoute.request(path)).status).toBe(404);
      expect(mocks.file).not.toHaveBeenCalled();

      const response = await filesRoute.request(path);
      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toContain('no-store');
    },
  );

  it('denies both workspace previews after signing has been revoked', async () => {
    const unavailable = { ...envelope, signingRevokedAt: new Date() };
    mocks.getSession.mockResolvedValue({ user: { id: 2 } });
    mocks.findEnvelope.mockResolvedValue(unavailable);
    mocks.findEnvelopeItem.mockResolvedValue({ ...item, envelope: unavailable });
    mocks.countVisibleEnvelopes.mockResolvedValue(1);

    for (const path of workspacePreviewPaths) {
      expect((await filesRoute.request(path)).status).toBe(404);
    }
    expect(mocks.file).not.toHaveBeenCalled();
  });

  it('scopes preview embedding authorization to its own team', async () => {
    mocks.verifyEmbeddingPresignToken
      .mockResolvedValueOnce({ userId: 2, teamId: 3 })
      .mockResolvedValueOnce({ userId: 2, teamId: 1 });
    mocks.countVisibleEnvelopes.mockResolvedValue(1);
    const path = `${workspacePreviewPaths[1]}?presignToken=fixture`;

    expect((await filesRoute.request(path)).status).toBe(404);
    expect(mocks.getEnvelopeWhereInput).not.toHaveBeenCalled();
    expect(mocks.file).not.toHaveBeenCalled();

    expect((await filesRoute.request(path)).status).toBe(200);
  });

  it('limits an envelope-scoped embedding token to the intended PDF', async () => {
    mocks.verifyEmbeddingPresignToken
      .mockResolvedValueOnce({ userId: 2, teamId: 1, scope: 'envelopeId:envelope_2' })
      .mockResolvedValueOnce({ userId: 2, teamId: 1, scope: 'documentId:1' });
    mocks.countVisibleEnvelopes.mockResolvedValue(1);
    const path = `${workspacePreviewPaths[1]}?presignToken=fixture`;

    expect((await filesRoute.request(path)).status).toBe(404);
    expect(mocks.file).not.toHaveBeenCalled();
    expect((await filesRoute.request(path)).status).toBe(200);
  });

  it('requires visibility in the caller team for a shared organisation template', async () => {
    mocks.verifyEmbeddingPresignToken.mockResolvedValue({ userId: 2, teamId: 3 });
    const template = { ...envelope, type: 'TEMPLATE', templateType: 'ORGANISATION' };
    mocks.findEnvelopeItem.mockResolvedValue({ ...item, envelope: template });
    mocks.getTeams
      .mockResolvedValueOnce([{ ...template.team, currentTeamRole: 'MEMBER' }])
      .mockResolvedValueOnce([{ organisationId: 'other_org', currentTeamRole: 'ADMIN' }])
      .mockResolvedValueOnce([{ ...template.team, currentTeamRole: 'ADMIN' }]);
    const path = `${workspacePreviewPaths[1]}?presignToken=fixture`;

    expect((await filesRoute.request(path)).status).toBe(404);
    expect((await filesRoute.request(path)).status).toBe(404);
    expect((await filesRoute.request(path)).status).toBe(200);
    expect(mocks.getTeams).toHaveBeenCalledWith({ userId: 2, teamId: 3 });
  });

  it('uses the requested original version for a private v2 API download', async () => {
    mocks.getApiTokenByToken.mockResolvedValue({ teamId: 1, user: { id: 2, disabled: false } });
    mocks.findEnvelopeItem.mockResolvedValue({ ...item, envelope });
    const api = new Hono<HonoEnv>();
    api.use(async (context, next) => {
      context.set('logger', pino({ level: 'silent' }));
      await next();
    });
    api.route('/', downloadRoute);

    const path = '/envelope/item/item_1/download';
    const headers = { Authorization: 'Bearer fixture-api-token' };
    expect((await api.request(`${path}?version=original`, { headers })).status).toBe(200);
    expect(mocks.file).toHaveBeenLastCalledWith({ type: 'BYTES', data: item.documentData.initialData });
    expect((await api.request(path, { headers })).status).toBe(200);
    expect(mocks.file).toHaveBeenLastCalledWith({ type: 'BYTES', data: item.documentData.data });
    expect((await api.request(path)).status).toBe(401);
  });
});
