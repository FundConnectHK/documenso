import { DocumentStatus, FieldType, RecipientRole, SendStatus, SigningStatus } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { deleteDocument } from './delete-document';

const mocks = vi.hoisted(() => ({
  findUser: vi.fn(),
  findEnvelope: vi.fn(),
  getMemberRoles: vi.fn(),
  findLockedEnvelope: vi.fn(),
  lockRows: vi.fn(),
  createAuditLog: vi.fn(),
  deleteEnvelope: vi.fn(),
  sendMail: vi.fn(),
  triggerWebhook: vi.fn(),
}));

vi.mock('@documenso/email/mailer', () => ({ mailer: { sendMail: mocks.sendMail } }));
vi.mock('@documenso/email/templates/document-cancel', () => ({ default: vi.fn() }));
vi.mock('@lingui/core/macro', () => ({ msg: vi.fn() }));
vi.mock('../../client-only/providers/i18n-server', () => ({ getI18nInstance: vi.fn() }));
vi.mock('../../constants/app', () => ({ NEXT_PUBLIC_WEBAPP_URL: vi.fn() }));
vi.mock('../../types/document-email', () => ({ extractDerivedDocumentEmailSettings: vi.fn() }));
vi.mock('../../types/webhook-payload', () => ({
  ZWebhookDocumentSchema: { parse: (value: unknown) => value },
  mapEnvelopeToWebhookDocumentPayload: (value: unknown) => value,
}));
vi.mock('../../utils/document', () => ({ isDocumentCompleted: vi.fn() }));
vi.mock('../../utils/document-audit-logs', () => ({
  createDocumentAuditLogData: (value: unknown) => value,
}));
vi.mock('../../utils/envelope', () => ({ unsafeBuildEnvelopeIdQuery: vi.fn() }));
vi.mock('../../utils/recipients', () => ({ isRecipientEmailValidForSending: vi.fn() }));
vi.mock('../../utils/render-email-with-i18n', () => ({ renderEmailWithI18N: vi.fn() }));
vi.mock('../email/get-email-context', () => ({ getEmailContext: vi.fn() }));
vi.mock('../team/get-member-roles', () => ({ getMemberRoles: mocks.getMemberRoles }));
vi.mock('../webhooks/trigger/trigger-webhook', () => ({ triggerWebhook: mocks.triggerWebhook }));
vi.mock('@documenso/prisma', () => ({
  prisma: {
    user: { findUnique: mocks.findUser },
    envelope: { findUnique: mocks.findEnvelope },
    $transaction: async (run: (tx: unknown) => Promise<unknown>) =>
      run({
        $queryRaw: mocks.lockRows,
        envelope: { findUnique: mocks.findLockedEnvelope, delete: mocks.deleteEnvelope },
        documentAuditLog: { create: mocks.createAuditLog },
      }),
  },
}));

const recipient = {
  email: 'responsible@example.test',
  role: RecipientRole.SIGNER,
  sendStatus: SendStatus.NOT_SENT,
  signingStatus: SigningStatus.NOT_SIGNED,
  signedAt: null,
};

const draft = {
  id: 'envelope_formal_draft',
  teamId: 54,
  userId: 10,
  status: DocumentStatus.DRAFT,
  deletedAt: null,
  recipients: [recipient],
  fields: [{ type: FieldType.SIGNATURE, inserted: false, signature: null }],
};

const discard = async (teamId = draft.teamId) =>
  deleteDocument({
    id: { type: 'documentId', id: 42 },
    userId: draft.userId,
    teamId,
    requestMetadata: { requestMetadata: {}, source: 'apiV2', auth: 'api' },
    onlyIfUnissuedDraft: true,
  });

describe('deleteDocument for unissued drafts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findUser.mockResolvedValue({ id: draft.userId, email: 'owner@example.test' });
    mocks.findEnvelope.mockResolvedValue(draft);
    mocks.findLockedEnvelope.mockResolvedValue(draft);
    mocks.getMemberRoles.mockResolvedValue([]);
  });

  it('checks and deletes the draft after locking, without notifying recipients', async () => {
    await expect(discard()).resolves.toMatchObject({ id: draft.id });
    expect(mocks.lockRows).toHaveBeenCalledTimes(3);
    expect(mocks.lockRows.mock.invocationCallOrder.at(-1)).toBeLessThan(
      mocks.findLockedEnvelope.mock.invocationCallOrder[0],
    );
    expect(mocks.deleteEnvelope).toHaveBeenCalledWith({ where: { id: draft.id } });
    expect(mocks.sendMail).not.toHaveBeenCalled();
    expect(mocks.triggerWebhook).not.toHaveBeenCalled();
  });

  it.each([
    ['pending distribution', { ...draft, status: DocumentStatus.PENDING }],
    ['sent recipient', { ...draft, recipients: [{ ...recipient, sendStatus: SendStatus.SENT }] }],
    [
      'signature evidence',
      { ...draft, fields: [{ type: FieldType.SIGNATURE, inserted: true, signature: { id: 7 } }] },
    ],
  ])('preserves a document when the locked read shows %s', async (_name, current) => {
    mocks.findLockedEnvelope.mockResolvedValue(current);

    await expect(discard()).rejects.toMatchObject({ message: 'DOCUMENT_ALREADY_ISSUED' });
    expect(mocks.createAuditLog).not.toHaveBeenCalled();
    expect(mocks.deleteEnvelope).not.toHaveBeenCalled();
    expect(mocks.triggerWebhook).not.toHaveBeenCalled();
  });

  it('rejects a request from a different team before locking the document', async () => {
    await expect(discard(draft.teamId + 1)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(mocks.lockRows).not.toHaveBeenCalled();
    expect(mocks.deleteEnvelope).not.toHaveBeenCalled();
  });
});
