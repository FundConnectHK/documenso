import { Prisma } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createDocumentFromTemplate } from './create-document-from-template';

const mocks = vi.hoisted(() => ({
  findTemplate: vi.fn(),
  findSourceData: vi.fn(),
  createMetadata: vi.fn(),
  createEnvelope: vi.fn(),
  duplicatePdf: vi.fn(),
}));

vi.mock('@documenso/prisma', () => {
  const database = {
    envelope: { findUnique: mocks.findTemplate, create: mocks.createEnvelope },
    documentMeta: { create: mocks.createMetadata },
    documentData: { findFirst: mocks.findSourceData },
  };

  return {
    prisma: {
      ...database,
      $transaction: vi.fn(async (callback: (tx: typeof database) => Promise<unknown>) => callback(database)),
    },
  };
});
vi.mock('../envelope/get-envelope-by-id', () => ({
  getEnvelopeWhereInput: vi.fn().mockResolvedValue({ envelopeWhereInput: { id: 'envelope_template' } }),
}));
vi.mock('../envelope/increment-id', () => ({
  incrementDocumentId: vi.fn().mockResolvedValue({ formattedDocumentId: 'document_1' }),
}));
vi.mock('../team/get-team-settings', () => ({ getTeamSettings: vi.fn().mockResolvedValue({}) }));
vi.mock('../../utils/document', () => ({ extractDerivedDocumentMeta: vi.fn().mockReturnValue({}) }));
vi.mock('../../universal/upload/get-file.server', () => ({
  getFileServerSide: vi.fn().mockResolvedValue(new Uint8Array([1])),
}));
vi.mock('../../universal/upload/put-file.server', () => ({
  putPdfFileServerSide: mocks.duplicatePdf,
}));
vi.mock('../webhooks/trigger/trigger-webhook', () => ({ triggerWebhook: vi.fn() }));

const draft = {
  id: { type: 'templateId' as const, id: 1 },
  envelopeId: 'envelope_tianlong_draft',
  teamId: 2,
  userId: 3,
  recipients: [],
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findTemplate.mockResolvedValue({
    id: 'envelope_template',
    secondaryId: 'template_1',
    title: 'Test template',
    authOptions: { globalAccessAuth: [], globalActionAuth: [] },
    envelopeItems: [{ id: 'item_1', documentDataId: 'file_1', title: 'Template' }],
    recipients: [],
  });
  mocks.createMetadata.mockResolvedValue({ id: 'metadata_1' });
  mocks.findSourceData.mockResolvedValue({ id: 'file_1' });
});

describe('idempotent template drafts', () => {
  it('does not copy PDF data when a concurrent request already owns the envelope ID', async () => {
    const duplicate = new Prisma.PrismaClientKnownRequestError('Existing envelope', {
      code: 'P2002',
      clientVersion: 'fixture',
    });
    mocks.createEnvelope.mockRejectedValue(duplicate);

    await expect(createDocumentFromTemplate(draft)).rejects.toBe(duplicate);

    expect(mocks.createEnvelope).toHaveBeenCalledOnce();
    expect(mocks.findSourceData).not.toHaveBeenCalled();
    expect(mocks.duplicatePdf).not.toHaveBeenCalled();
  });

  it('copies new PDF data only after claiming the envelope', async () => {
    const copyFailure = new Error('Mocked PDF copy failure');
    mocks.createEnvelope.mockResolvedValue({ id: draft.envelopeId });
    mocks.duplicatePdf.mockRejectedValue(copyFailure);

    await expect(createDocumentFromTemplate(draft)).rejects.toBe(copyFailure);

    expect(mocks.createEnvelope).toHaveBeenCalledBefore(mocks.duplicatePdf);
  });
});
