import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createDocumentFromDirectTemplate } from '../template/create-document-from-direct-template';
import { sendDocument } from './send-document';

const mocks = vi.hoisted(() => ({
  findEnvelope: vi.fn(),
  createEnvelope: vi.fn(),
  updateRecipient: vi.fn(),
  findRecipients: vi.fn(),
  getFile: vi.fn(),
  triggerJob: vi.fn(),
  lock: vi.fn(),
}));

vi.mock('@documenso/prisma', () => ({
  prisma: {
    envelope: { findFirst: mocks.findEnvelope, findFirstOrThrow: mocks.findEnvelope },
    documentMeta: {
      create: vi.fn().mockResolvedValue({ id: 'meta', allowDictateNextSigner: true }),
    },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        $queryRaw: mocks.lock,
        envelope: {
          create: mocks.createEnvelope,
          findUnique: mocks.findEnvelope,
          update: mocks.findEnvelope,
        },
        envelopeAttachment: { findMany: vi.fn().mockResolvedValue([]) },
        recipient: {
          create: vi.fn().mockResolvedValue({ id: 5, token: 'test', fields: [] }),
          findMany: mocks.findRecipients,
          update: mocks.updateRecipient,
          updateMany: vi.fn(),
        },
        field: { createMany: vi.fn() },
        documentAuditLog: { createMany: vi.fn() },
      }),
  },
}));
vi.mock('../envelope/get-envelope-by-id', () => ({
  getEnvelopeWhereInput: vi.fn().mockResolvedValue({ envelopeWhereInput: {} }),
}));
vi.mock('../envelope/increment-id', () => ({
  incrementDocumentId: vi
    .fn()
    .mockResolvedValue({ documentId: 42, formattedDocumentId: 'document_42' }),
}));
vi.mock('../../jobs/client', () => ({ jobs: { triggerJob: mocks.triggerJob } }));
vi.mock('../webhooks/trigger/trigger-webhook', () => ({ triggerWebhook: vi.fn() }));
vi.mock('../../types/webhook-payload', () => ({
  ZWebhookDocumentSchema: { parse: (value: unknown) => value },
  mapEnvelopeToWebhookDocumentPayload: (value: unknown) => value,
}));
vi.mock('../team/get-team-settings', () => ({ getTeamSettings: vi.fn().mockResolvedValue({}) }));
vi.mock('../pdf/insert-form-values-in-pdf', () => ({ insertFormValuesInPdf: vi.fn() }));
vi.mock('../../universal/upload/put-file.server', () => ({
  putNormalizedPdfFileServerSide: vi.fn(),
  putPdfFileServerSide: vi.fn().mockResolvedValue({ documentData: { id: 'pdf' } }),
}));
vi.mock('../../universal/upload/get-file.server', () => ({ getFileServerSide: mocks.getFile }));

const request = {
  id: { type: 'envelopeId', id: 'envelope_1' },
  userId: 10,
  teamId: 54,
  requestMetadata: { source: 'apiV2', auth: 'api', requestMetadata: {} },
} as const;
const directRequest = {
  directRecipientEmail: 'direct@example.test',
  directTemplateToken: 'direct',
  signedFieldValues: [],
  templateUpdatedAt: new Date(),
  requestMetadata: request.requestMetadata,
};
const signer = {
  id: 5,
  role: 'SIGNER',
  name: 'Signed',
  email: directRequest.directRecipientEmail,
  fields: [],
  authOptions: { accessAuth: [], actionAuth: [] },
  sendStatus: 'SENT',
  signingStatus: 'SIGNED',
};
const pending = {
  ...signer,
  id: 6,
  name: 'Next',
  email: 'next@example.test',
  signingStatus: 'NOT_SIGNED',
  sendStatus: 'NOT_SENT',
};
const document = {
  id: request.id.id,
  teamId: request.teamId,
  userId: request.userId,
  secondaryId: 'document_42',
  title: 'Local fixture',
  status: 'PENDING',
  authOptions: { globalAccessAuth: [], globalActionAuth: [] },
  fields: [signer, pending].map(({ id }) => ({ type: 'SIGNATURE', recipientId: id })),
  envelopeItems: [{ id: 'item', documentData: {} }],
  documentMeta: { signingOrder: 'SEQUENTIAL', allowDictateNextSigner: true },
  recipients: [signer],
};
const template = {
  ...document,
  secondaryId: 'template_23',
  directLink: { enabled: true, directTemplateRecipientId: signer.id },
  updatedAt: directRequest.templateUpdatedAt,
};

describe('invitation policy at distribution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('NEXT_PRIVATE_SIGNING_MAIL_MODE', 'strict');
    vi.stubEnv('NEXT_PRIVATE_SIGNING_MAIL_SENDERS', '{"54":[11]}');
    mocks.findEnvelope.mockResolvedValue(document);
    mocks.createEnvelope.mockResolvedValue(document);
    mocks.triggerJob.mockResolvedValue(undefined);
  });

  afterEach(() => vi.unstubAllEnvs());

  it('seals a single direct signature without sender permission even when owner notification fails', async () => {
    mocks.findEnvelope.mockResolvedValueOnce(template);
    mocks.triggerJob.mockRejectedValueOnce(new Error('owner notification unavailable'));
    await expect(createDocumentFromDirectTemplate(directRequest)).resolves.toMatchObject({
      documentId: 42,
    });
    expect(mocks.lock).toHaveBeenCalledOnce();
    expect(mocks.triggerJob.mock.calls.map(([job]) => job.name)).toEqual([
      'send.document.created.from.direct.template.email',
      'internal.seal-document',
    ]);
  });

  it('does not require invitation permission to seal when only copies remain', async () => {
    mocks.findEnvelope.mockResolvedValue({
      ...document,
      recipients: [signer, { ...pending, role: 'CC' }],
    });
    await sendDocument(request);
    expect(mocks.triggerJob).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: 'internal.seal-document' }),
    );
  });

  it('denies an unapproved direct template handoff before copying files or recording signatures', async () => {
    mocks.findEnvelope.mockResolvedValueOnce({ ...template, recipients: [signer, pending] });
    await expect(createDocumentFromDirectTemplate(directRequest)).rejects.toMatchObject({
      statusCode: 403,
    });
    expect(mocks.getFile).not.toHaveBeenCalled();
    expect(mocks.createEnvelope).not.toHaveBeenCalled();
    expect(mocks.triggerJob).not.toHaveBeenCalled();
  });

  it('queues a dictated recipient without prematurely marking an invitation delivered', async () => {
    vi.stubEnv('NEXT_PRIVATE_SIGNING_MAIL_SENDERS', '{"54":[10]}');
    const nextSigner = { name: 'New', email: 'new@example.test' };
    const created = { ...document, recipients: [signer, pending] };
    mocks.findEnvelope
      .mockResolvedValueOnce({ ...template, recipients: [signer, pending] })
      .mockResolvedValue(created);
    mocks.createEnvelope.mockResolvedValue(created);
    mocks.findRecipients.mockResolvedValue([pending]);
    await createDocumentFromDirectTemplate({ ...directRequest, nextSigner });
    expect(mocks.updateRecipient).toHaveBeenCalledExactlyOnceWith({
      where: { id: pending.id },
      data: nextSigner,
    });
    expect(mocks.triggerJob).toHaveBeenCalledWith({
      name: 'send.signing.requested.email',
      payload: expect.objectContaining({ recipientId: pending.id, userId: request.userId }),
    });
  });

  it('queues only the current pending recipient when an approved sender retries', async () => {
    mocks.findEnvelope.mockResolvedValue({ ...document, recipients: [signer, pending] });
    await sendDocument({ ...request, userId: 11 });
    expect(mocks.triggerJob).toHaveBeenCalledExactlyOnceWith({
      name: 'send.signing.requested.email',
      payload: expect.objectContaining({ recipientId: pending.id, userId: 11 }),
    });
  });

  it('still rejects an unauthorised invitation and an unapproved handoff owner', async () => {
    mocks.findEnvelope.mockResolvedValue({ ...document, recipients: [signer, pending] });
    await expect(sendDocument(request)).rejects.toMatchObject({ statusCode: 403 });
    mocks.findEnvelope.mockResolvedValue({
      ...document,
      recipients: [pending, { ...pending, id: 7 }],
    });
    await expect(sendDocument({ ...request, userId: 11 })).rejects.toMatchObject({
      statusCode: 403,
    });
    expect(mocks.lock).not.toHaveBeenCalled();
    expect(mocks.triggerJob).not.toHaveBeenCalled();
  });
});
