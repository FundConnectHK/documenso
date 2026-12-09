import { DocumentDistributionMethod, DocumentSigningOrder, FieldType, Prisma, RecipientRole } from '@prisma/client';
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
    envelope: { findFirst: mocks.findTemplate, create: mocks.createEnvelope },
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
vi.mock('../../utils/document', () => ({
  extractDerivedDocumentMeta: vi.fn((_settings, metadata) => metadata),
}));
vi.mock('../../universal/upload/get-file.server', () => ({
  getFileServerSide: vi.fn().mockResolvedValue(new Uint8Array([1])),
}));
vi.mock('../../universal/upload/put-file.server', () => ({
  putNormalizedPdfFileServerSide: mocks.duplicatePdf,
}));
vi.mock('../rate-limit/assert-organisation-rates-and-limits', () => ({ assertOrganisationRatesAndLimits: vi.fn() }));
vi.mock('../webhooks/trigger/trigger-webhook', () => ({ triggerWebhook: vi.fn() }));

const draft = {
  id: { type: 'templateId' as const, id: 1 },
  envelopeId: 'envelope_tianlong_draft',
  teamId: 2,
  userId: 3,
  recipients: [],
  requestMetadata: { requestMetadata: {}, source: 'apiV2', auth: 'api' } as const,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findTemplate.mockResolvedValue({
    id: 'envelope_template',
    secondaryId: 'template_1',
    team: { organisationId: 'org_fixture' }, signatureLevel: 'SES', contents: [],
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

it.each([
  { name: 'formal onboarding', formal: true, allowDictateNextSigner: false },
  { name: 'ordinary', formal: false, allowDictateNextSigner: true },
])('uses the issued recipient order for $name drafts', async ({ formal, allowDictateNextSigner }) => {
  const template = await mocks.findTemplate();
  const recipients = [
    { id: 11, name: 'Applicant', email: 'applicant@example.test' },
    { id: 12, name: 'Company', email: 'company@example.test' },
  ];
  mocks.findTemplate.mockResolvedValue({
    ...template,
    documentMeta: {
      allowDictateNextSigner: true,
      distributionMethod: DocumentDistributionMethod.EMAIL,
      signingOrder: DocumentSigningOrder.SEQUENTIAL,
    },
    recipients: recipients.map((recipient, index) => ({
      ...recipient,
      role: RecipientRole.SIGNER,
      signingOrder: index + 1,
      fields: [{ type: FieldType.SIGNATURE }],
    })),
  });
  const stopAfterMetadata = new Error('Envelope creation sentinel');
  mocks.createEnvelope.mockRejectedValue(stopAfterMetadata);

  await expect(createDocumentFromTemplate({
    ...draft,
    recipients,
    externalId: formal ? `service-core-formal-onboarding-v1-generic-42-${'a'.repeat(64)}` : undefined,
    override: { allowDictateNextSigner: true },
  })).rejects.toBe(stopAfterMetadata);
  expect(mocks.createMetadata).toHaveBeenCalledWith({
    data: expect.objectContaining({
      allowDictateNextSigner,
      distributionMethod: DocumentDistributionMethod.EMAIL,
      signingOrder: DocumentSigningOrder.SEQUENTIAL,
    }),
  });
});
