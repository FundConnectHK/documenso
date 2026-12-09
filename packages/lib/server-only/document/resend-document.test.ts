import {
  DocumentSigningOrder,
  DocumentStatus,
  RecipientRole,
  SendStatus,
  SigningStatus,
} from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { resendDocument } from './resend-document';

const mocks = vi.hoisted(() => ({
  findEnvelope: vi.fn(),
  lockEnvelope: vi.fn(),
  findMeta: vi.fn(),
  findManyRecipients: vi.fn(),
  updateRecipients: vi.fn(),
  sendMail: vi.fn(),
  triggerJob: vi.fn(),
}));

vi.mock('../../jobs/client', () => ({ jobs: { triggerJob: mocks.triggerJob } }));
vi.mock('@documenso/email/mailer', () => ({ mailer: { sendMail: mocks.sendMail } }));
vi.mock('@documenso/email/templates/document-invite', () => ({
  DocumentInviteEmailTemplate: vi.fn(),
}));
vi.mock('@lingui/core/macro', () => ({ msg: vi.fn(), t: vi.fn() }));
vi.mock('../../client-only/providers/i18n-server', () => ({
  getI18nInstance: async () => ({ _: () => 'Test reminder' }),
}));
vi.mock('../../constants/app', () => ({ IS_DOCUMENSO_CLOUD: () => false,  NEXT_PUBLIC_WEBAPP_URL: vi.fn() }));
vi.mock('@documenso/lib/constants/envelope-expiration', () => ({
  resolveExpiresAt: () => new Date(),
}));
vi.mock('../../types/document-email', () => ({
  extractDerivedDocumentEmailSettings: () => ({ recipientSigningRequest: true }),
}));
vi.mock('../../types/webhook-payload', () => ({
  ZWebhookDocumentSchema: { parse: (data: unknown) => data },
  mapEnvelopeToWebhookDocumentPayload: () => ({ id: 42 }),
}));
vi.mock('../../utils/render-email-with-i18n', () => ({ renderEmailWithI18N: vi.fn() }));
vi.mock('../email/get-email-context', () => ({
  getEmailContext: async () => ({ senderEmail: 'sender@example.test', emailTransport: { sendMail: mocks.sendMail }, claims: { flags: {} }, settings: { includeSenderDetails: false } }),
}));
vi.mock('../envelope/get-envelope-by-id', () => ({
  getEnvelopeWhereInput: vi.fn().mockResolvedValue({ envelopeWhereInput: {} }),
}));
vi.mock('../rate-limit/assert-organisation-rates-and-limits', () => ({ assertOrganisationRatesAndLimits: vi.fn() }));
vi.mock('../webhooks/trigger/trigger-webhook', () => ({ triggerWebhook: vi.fn() }));
vi.mock('@documenso/prisma', () => ({
  prisma: {
    user: { findFirstOrThrow: vi.fn().mockResolvedValue({ id: 10, email: 'sender@example.test' }) },
    envelope: { findUnique: mocks.findEnvelope, findFirst: mocks.findEnvelope },
    recipient: { update: vi.fn(), updateMany: vi.fn() },
    documentAuditLog: { create: vi.fn() },
    $transaction: (run: (tx: unknown) => Promise<unknown>) =>
      run({
        $queryRaw: mocks.lockEnvelope,
        envelope: { findUnique: mocks.findEnvelope },
        documentMeta: { findUniqueOrThrow: mocks.findMeta },
        recipient: { findMany: mocks.findManyRecipients, updateMany: mocks.updateRecipients },
      }),
  },
}));

const applicant = {
  id: 97,
  role: RecipientRole.SIGNER,
  signingOrder: 1,
  signingStatus: SigningStatus.NOT_SIGNED,
  sendStatus: SendStatus.SENT,
  name: 'Party B',
  email: 'applicant@example.test',
};
const platform = {
  ...applicant,
  id: 17,
  signingOrder: 2,
  name: 'Party A',
  email: 'platform@example.test',
};
const envelope = {
  id: 'envelope_formal',
  secondaryId: 'document_42',
  teamId: 54,
  team: { organisation: { organisationClaim: { recipientCount: 10 } } },
  externalId: `service-core-formal-onboarding-v1-generic-42-${'a'.repeat(64)}`,
  status: DocumentStatus.PENDING,
  documentMeta: {},
  recipients: [applicant, platform],
};
const resend = (recipients: number[]) =>
  resendDocument({
    id: { type: 'envelopeId', id: envelope.id },
    userId: 10,
    teamId: envelope.teamId,
    recipients,
    requestMetadata: { requestMetadata: {}, source: 'apiV2', auth: 'api' },
  });

describe('resendDocument for formal onboarding', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findEnvelope.mockResolvedValue(envelope);
    mocks.findMeta.mockResolvedValue({ signingOrder: DocumentSigningOrder.SEQUENTIAL });
    mocks.findManyRecipients.mockResolvedValue([platform, applicant]);
  });

  it('rejects a request to remind Party A before Party B signs', async () => {
    await expect(resend([platform.id])).rejects.toThrow('Only the current signing recipient');
    expect(mocks.lockEnvelope).toHaveBeenCalled();
    expect(mocks.findManyRecipients).toHaveBeenCalledExactlyOnceWith({
      where: { envelopeId: envelope.id, role: RecipientRole.SIGNER },
    });
    expect(mocks.updateRecipients).not.toHaveBeenCalled();
    expect(mocks.sendMail).not.toHaveBeenCalled();
  });

  it('queues the tracked first delivery if the current signer has not been mailed', async () => {
    mocks.findManyRecipients.mockResolvedValue([
      platform,
      { ...applicant, sendStatus: SendStatus.NOT_SENT },
    ]);

    await resend([applicant.id, platform.id]);

    expect(mocks.triggerJob).toHaveBeenCalledExactlyOnceWith({
      name: 'send.signing.requested.email',
      payload: {
        documentId: 42,
        recipientId: applicant.id,
        userId: 10,
        forceOnboardingInvite: true,
        requestMetadata: {},
      },
    });
    expect(mocks.sendMail).not.toHaveBeenCalled();
  });

  it.each([applicant, platform])('only mails the active signer $name', async (active) => {
    if (active.id === platform.id) {
      mocks.findManyRecipients.mockResolvedValue([
        platform,
        { ...applicant, signingStatus: SigningStatus.SIGNED },
      ]);
    }

    await resend([applicant.id, platform.id]);

    expect(mocks.updateRecipients).toHaveBeenCalledExactlyOnceWith({
      where: { id: { in: [active.id] } },
      data: { expiresAt: expect.any(Date), expirationNotifiedAt: null },
    });
    expect(mocks.sendMail).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        to: { address: active.email, name: active.name },
      }),
    );
  });

  it('does not remind a later signer after the current signer declined', async () => {
    mocks.findManyRecipients.mockResolvedValue([
      platform,
      { ...applicant, signingStatus: SigningStatus.REJECTED },
    ]);

    await expect(resend([platform.id])).rejects.toThrow('Only the current signing recipient');
    expect(mocks.sendMail).not.toHaveBeenCalled();
  });

  it('preserves generic reminder selection for other documents', async () => {
    mocks.findEnvelope.mockResolvedValue({ ...envelope, externalId: null });
    mocks.findManyRecipients.mockResolvedValue([applicant, platform]);

    await resend([applicant.id, platform.id]);

    expect(mocks.updateRecipients).toHaveBeenCalledExactlyOnceWith({
      where: { id: { in: [applicant.id, platform.id] } },
      data: { expiresAt: expect.any(Date), expirationNotifiedAt: null },
    });
    expect(mocks.sendMail).toHaveBeenCalledTimes(2);
  });
});
