import { DocumentStatus, EnvelopeType } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { sendDocument } from '../document/send-document';
import { createDocumentFromDirectTemplate } from '../template/create-document-from-direct-template';
import { createDocumentFromTemplate } from '../template/create-document-from-template';
import { createTemplateDirectLink } from '../template/create-template-direct-link';
import { getTemplateByDirectLinkToken } from '../template/get-template-by-direct-link-token';
import { toggleTemplateDirectLink } from '../template/toggle-template-direct-link';
import { createEnvelope } from './create-envelope';
import { duplicateEnvelope } from './duplicate-envelope';
import { updateEnvelope } from './update-envelope';

const mocks = vi.hoisted(() => ({
  envelope: vi.fn(),
  team: vi.fn(),
  transaction: vi.fn(),
  triggerJob: vi.fn(),
  toggleLink: vi.fn(),
}));

vi.mock('@documenso/prisma', () => ({
  prisma: {
    envelope: { findUnique: mocks.envelope, findFirst: mocks.envelope },
    team: { findFirst: mocks.team },
    templateDirectLink: { update: mocks.toggleLink },
    $transaction: mocks.transaction,
  },
}));
vi.mock('./get-envelope-by-id', () => ({
  getEnvelopeWhereInput: vi.fn().mockResolvedValue({ envelopeWhereInput: {} }),
}));
vi.mock('../../jobs/client', () => ({ jobs: { triggerJob: mocks.triggerJob } }));
vi.mock('../webhooks/trigger/trigger-webhook', () => ({ triggerWebhook: vi.fn() }));
vi.mock('../team/get-team-settings', () => ({ getTeamSettings: vi.fn() }));
vi.mock('../pdf/insert-form-values-in-pdf', () => ({ insertFormValuesInPdf: vi.fn() }));
vi.mock('../pdf/normalize-pdf', () => ({ normalizePdf: vi.fn() }));
vi.mock('../../universal/upload/put-file.server', () => ({
  putNormalizedPdfFileServerSide: vi.fn(),
  putPdfFileServerSide: vi.fn(),
}));
vi.mock('../../universal/upload/get-file.server', () => ({ getFileServerSide: vi.fn() }));

const request = {
  id: { type: 'envelopeId', id: 'envelope_retired' },
  teamId: 1,
  userId: 2,
  requestMetadata: { source: 'apiV2', auth: 'api', requestMetadata: {} },
} as const;

const directRequest = {
  directRecipientEmail: 'recipient@example.test',
  directTemplateToken: 'direct',
  signedFieldValues: [],
  templateUpdatedAt: new Date(),
  requestMetadata: request.requestMetadata,
};

const disabled = { code: 'INVALID_REQUEST', message: expect.stringContaining('letter of intent') };

describe.each([
  'service-core-team-onboarding-intent-v1-1',
  'service-core-team-onboarding-intent-v2-2',
])('retired letter of intent %s', (externalId) => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.envelope.mockResolvedValue({
      externalId,
      type: EnvelopeType.DOCUMENT,
      status: DocumentStatus.DRAFT,
    });
  });

  it('rejects new document and template requests before processing files', async () => {
    for (const type of [EnvelopeType.DOCUMENT, EnvelopeType.TEMPLATE]) {
      await expect(
        createEnvelope({
          ...request,
          internalVersion: 2,
          data: { type, title: 'Draft', externalId, envelopeItems: [] },
        }),
      ).rejects.toMatchObject(disabled);
    }
    await expect(
      createDocumentFromTemplate({ ...request, recipients: [], externalId }),
    ).rejects.toMatchObject(disabled);
    await expect(
      createDocumentFromDirectTemplate({ ...directRequest, directTemplateExternalId: externalId }),
    ).rejects.toMatchObject(disabled);
    expect(mocks.envelope).not.toHaveBeenCalled();
    expect(mocks.team).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('blocks copying, issuing and changing the agreement identifier in either direction', async () => {
    await expect(duplicateEnvelope(request)).rejects.toMatchObject(disabled);
    await expect(sendDocument({ ...request, forceOnboardingInvite: true })).rejects.toMatchObject(
      disabled,
    );
    await expect(updateEnvelope({ ...request, data: { externalId: null } })).rejects.toMatchObject(
      disabled,
    );
    mocks.envelope.mockResolvedValueOnce({ externalId: null });
    await expect(updateEnvelope({ ...request, data: { externalId } })).rejects.toMatchObject(
      disabled,
    );
    expect(mocks.triggerJob).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('blocks retired template defaults and direct links, even with a replacement ID', async () => {
    const template = {
      type: EnvelopeType.TEMPLATE,
      externalId,
      envelopeItems: [{ documentData: { id: 'source' } }],
    };
    mocks.envelope.mockResolvedValueOnce(template);
    await expect(createTemplateDirectLink(request)).rejects.toMatchObject(disabled);
    mocks.envelope.mockResolvedValue({ ...template, directLink: { id: 'direct', enabled: true } });
    await expect(createDocumentFromTemplate({ ...request, recipients: [] })).rejects.toMatchObject(
      disabled,
    );
    await expect(
      createDocumentFromTemplate({ ...request, recipients: [], externalId: 'relabelled' }),
    ).rejects.toMatchObject(disabled);
    await expect(getTemplateByDirectLinkToken({ token: 'direct' })).rejects.toMatchObject(disabled);
    await expect(createDocumentFromDirectTemplate(directRequest)).rejects.toMatchObject(disabled);
    await expect(
      toggleTemplateDirectLink({ ...request, templateId: 1, enabled: true }),
    ).rejects.toMatchObject(disabled);
    expect(mocks.toggleLink).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});
