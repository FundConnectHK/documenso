import {
  DocumentSigningOrder,
  DocumentStatus,
  RecipientRole,
  SendStatus,
  SigningStatus,
} from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resendDocument } from './resend-document';

const mocks = vi.hoisted(() => ({
  findEnvelope: vi.fn(),
  lockEnvelope: vi.fn(),
  findMeta: vi.fn(),
  findManyRecipients: vi.fn(),
  findActive: vi.fn(),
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
  getI18nInstance: () => ({ _: () => 'Test reminder' }),
}));
vi.mock('../../constants/app', () => ({ NEXT_PUBLIC_WEBAPP_URL: vi.fn() }));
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
  getEmailContext: () => ({ senderEmail: 'sender@example.test' }),
}));
vi.mock('../envelope/get-envelope-by-id', () => ({
  getEnvelopeWhereInput: vi.fn().mockResolvedValue({ envelopeWhereInput: {} }),
}));
vi.mock('../webhooks/trigger/trigger-webhook', () => ({ triggerWebhook: vi.fn() }));
vi.mock('@documenso/prisma', () => ({
  prisma: {
    user: { findFirstOrThrow: vi.fn().mockResolvedValue({ id: 10, email: 'sender@example.test' }) },
    envelope: { findUnique: mocks.findEnvelope },
    documentAuditLog: { create: vi.fn() },
    $transaction: async (run: (tx: unknown) => Promise<unknown>) =>
      run({
        $queryRaw: mocks.lockEnvelope,
        envelope: { findUnique: mocks.findEnvelope },
        documentMeta: { findUniqueOrThrow: mocks.findMeta },
        recipient: {
          findMany: mocks.findManyRecipients,
          findFirst: mocks.findActive,
          updateMany: mocks.updateRecipients,
        },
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
  externalId: `service-core-formal-onboarding-v1-generic-42-${'a'.repeat(64)}`,
  status: DocumentStatus.PENDING,
  documentMeta: {},
  recipients: [applicant, platform],
};
const resend = async (recipients: number[]) =>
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
    vi.stubEnv('NEXT_PRIVATE_SIGNING_MAIL_MODE', 'strict');
    vi.stubEnv('NEXT_PRIVATE_SIGNING_MAIL_SENDERS', '{"54":[10]}');
    mocks.findEnvelope.mockResolvedValue(envelope);
    mocks.findMeta.mockResolvedValue({ signingOrder: DocumentSigningOrder.SEQUENTIAL });
    mocks.findManyRecipients.mockResolvedValue([platform, applicant]);
  });

  afterEach(() => vi.unstubAllEnvs());

  it.each([
    'service-core-team-onboarding-intent-v1-123',
    'service-core-team-onboarding-intent-v2-123',
  ])(
    'does not renew or send a reminder for %s even after a concurrent change',
    async (externalId) => {
      mocks.findEnvelope
        .mockResolvedValueOnce(envelope)
        .mockResolvedValueOnce({ ...envelope, externalId });
      await expect(resend([applicant.id])).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
      expect(mocks.lockEnvelope).toHaveBeenCalledOnce();
      expect(mocks.findMeta).not.toHaveBeenCalled();
      expect(mocks.updateRecipients).not.toHaveBeenCalled();
      expect(mocks.triggerJob).not.toHaveBeenCalled();
      expect(mocks.sendMail).not.toHaveBeenCalled();
    },
  );

  it('denies an unapproved reminder before changing recipient state', async () => {
    vi.stubEnv('NEXT_PRIVATE_SIGNING_MAIL_MODE', 'strict');
    vi.stubEnv('NEXT_PRIVATE_SIGNING_MAIL_SENDERS', '{"54":[9]}');
    await expect(resend([applicant.id])).rejects.toMatchObject({ statusCode: 403 });
    expect(mocks.lockEnvelope).not.toHaveBeenCalled();
    expect(mocks.sendMail).not.toHaveBeenCalled();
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
    vi.stubEnv('NEXT_PRIVATE_SIGNING_MAIL_MODE', 'strict');
    vi.stubEnv('NEXT_PRIVATE_SIGNING_MAIL_SENDERS', '{"54":[10]}');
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

  it('retries an ordinary undelivered handoff through the worker without forcing email', async () => {
    const active = { ...platform, sendStatus: SendStatus.NOT_SENT };
    mocks.findEnvelope.mockResolvedValue({ ...envelope, externalId: null });
    mocks.findManyRecipients.mockResolvedValue([active]);
    mocks.findActive.mockResolvedValue(active);

    await resend([active.id]);

    expect(mocks.triggerJob).toHaveBeenCalledExactlyOnceWith({
      name: 'send.signing.requested.email',
      payload: { documentId: 42, recipientId: active.id, userId: 10, requestMetadata: {} },
    });
    expect(mocks.sendMail).not.toHaveBeenCalled();
  });

  it('does not retry a later ordinary recipient before their turn', async () => {
    mocks.findEnvelope.mockResolvedValue({ ...envelope, externalId: null });
    mocks.findManyRecipients.mockResolvedValue([{ ...platform, sendStatus: SendStatus.NOT_SENT }]);
    mocks.findActive.mockResolvedValue(applicant);

    await expect(resend([platform.id])).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(mocks.updateRecipients).not.toHaveBeenCalled();
    expect(mocks.triggerJob).not.toHaveBeenCalled();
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
