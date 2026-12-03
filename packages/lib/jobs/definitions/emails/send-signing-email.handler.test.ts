import { beforeEach, describe, expect, it, vi } from 'vitest';

import { viewedDocument } from '../../../server-only/document/viewed-document';
import type { JobRunIO } from '../../client/_internal/job';
import { run } from './send-signing-email.handler';

const mocks = vi.hoisted(() => ({
  envelope: vi.fn(),
  recipient: vi.fn(),
  viewedEnvelope: vi.fn(),
  getEmailContext: vi.fn(),
  sendMail: vi.fn(),
  currentEnvelope: vi.fn(),
  updateRecipient: vi.fn(),
  audit: vi.fn(),
}));

vi.mock('@documenso/prisma', () => ({
  prisma: {
    user: { findFirstOrThrow: vi.fn().mockResolvedValue({ id: 17 }) },
    envelope: { findFirstOrThrow: mocks.envelope, findUniqueOrThrow: mocks.viewedEnvelope },
    recipient: {
      findFirst: mocks.recipient,
      findFirstOrThrow: mocks.recipient,
      update: mocks.updateRecipient,
    },
    documentAuditLog: { create: mocks.audit },
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
      return await fn({
        $queryRaw: vi.fn(),
        documentAuditLog: { create: mocks.audit },
        envelope: { findUnique: mocks.currentEnvelope },
        recipient: { update: mocks.updateRecipient },
      });
    }),
  },
}));
vi.mock('@documenso/email/mailer', () => ({ mailer: { sendMail: mocks.sendMail } }));
vi.mock('@documenso/email/templates/document-invite', () => ({ default: vi.fn() }));
vi.mock('@lingui/core/macro', () => ({ msg: vi.fn(), t: vi.fn() }));
vi.mock('../../../client-only/providers/i18n-server', () => ({
  getI18nInstance: vi.fn().mockResolvedValue({ _: () => 'Sign' }),
}));
vi.mock('../../../utils/render-email-with-i18n', () => ({
  renderEmailWithI18N: vi.fn().mockResolvedValue('local fixture'),
}));
vi.mock('../../../server-only/email/get-email-context', () => ({
  getEmailContext: mocks.getEmailContext,
}));
vi.mock('../../../server-only/webhooks/trigger/trigger-webhook', () => ({
  triggerWebhook: vi.fn(),
}));
vi.mock('../../../types/webhook-payload', () => ({
  ZWebhookDocumentSchema: { parse: (value: unknown) => value },
  mapEnvelopeToWebhookDocumentPayload: (value: unknown) => value,
}));

const externalId = `service-core-tianlong-individual-v2-123-${'a'.repeat(64)}`;
const formalExternalId = `service-core-formal-onboarding-v1-generic-123-${'a'.repeat(64)}`;
const stopBeforeEmail = new Error('Stop before rendering or delivery');
const envelope = {
  id: 'envelope_1',
  externalId,
  documentMeta: { distributionMethod: 'NONE', emailSettings: { recipientSigningRequest: false } },
  signingRevokedAt: null,
};
const recipient = {
  envelopeId: envelope.id,
  role: 'SIGNER',
  sendStatus: 'NOT_SENT',
  email: 'signer@example.test',
};
const io: JobRunIO = {
  runTask: async (_key, action) => await action(),
  triggerJob: vi.fn(),
  wait: vi.fn(),
  logger: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), log: vi.fn(), warn: vi.fn() },
};
const runInvitation = async (forceOnboardingInvite: boolean) =>
  await run({ payload: { userId: 17, documentId: 23, recipientId: 29, forceOnboardingInvite }, io });

describe('designated signer invitation delivery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.updateRecipient.mockReset();
    mocks.envelope.mockResolvedValue(envelope);
    mocks.recipient.mockResolvedValue(recipient);
    mocks.getEmailContext.mockRejectedValue(stopBeforeEmail);
  });

  it.each([externalId, 'service-core-team-onboarding-intent-v1-123', 'service-core-team-onboarding-intent-v2-123'])(
    'processes an invitation for %s with template email disabled',
    async (id) => {
      mocks.envelope.mockResolvedValue({ ...envelope, externalId: id });
      await expect(runInvitation(true)).rejects.toBe(stopBeforeEmail);
      expect(mocks.getEmailContext).toHaveBeenCalledOnce();
      expect(mocks.sendMail).not.toHaveBeenCalled();
    },
  );

  it('leaves normal documents governed by their own template settings', async () => {
    await expect(runInvitation(false)).resolves.toBeUndefined();
    mocks.envelope.mockResolvedValue({ ...envelope, externalId: 'ordinary-document' });
    await expect(runInvitation(true)).resolves.toBeUndefined();
    mocks.envelope.mockResolvedValue({
      ...envelope,
      externalId: 'service-core-team-onboarding-intent-v1-123-unrecognized',
    });
    await expect(runInvitation(true)).resolves.toBeUndefined();
    expect(mocks.getEmailContext).not.toHaveBeenCalled();
  });

  it('skips revoked envelopes, mismatched recipients, and previously delivered invites', async () => {
    mocks.envelope.mockResolvedValueOnce({ ...envelope, signingRevokedAt: new Date() });
    mocks.recipient
      .mockResolvedValueOnce(recipient)
      .mockResolvedValueOnce({ ...recipient, envelopeId: 'other_envelope' })
      .mockResolvedValueOnce({ ...recipient, sendStatus: 'SENT' });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(runInvitation(true)).resolves.toBeUndefined();
    }
    expect(mocks.getEmailContext).not.toHaveBeenCalled();
  });

  it.each([
    [externalId, 1],
    ['service-core-team-onboarding-intent-v1-123', 1],
    ['service-core-team-onboarding-intent-v2-123', 1],
    [formalExternalId, 1],
    [formalExternalId, 2],
  ])('delivers a queued invitation after opening %s as signer %i', async (id, signingOrder) => {
    const signingEnvelope = {
      ...envelope,
      externalId: id,
      status: 'PENDING',
      documentMeta: { ...envelope.documentMeta, signingOrder: 'SEQUENTIAL' },
    };
    const signer = {
      ...recipient,
      id: 29,
      name: 'Signer',
      readStatus: 'NOT_OPENED',
      token: 'local-fixture-token',
      signingOrder,
      signingStatus: 'NOT_SIGNED',
      envelope: { externalId: id },
    };
    const recipients =
      signingOrder === 1
        ? [signer]
        : [{ ...signer, id: 28, signingOrder: 1, signingStatus: 'SIGNED' }, signer];
    mocks.recipient.mockResolvedValue(signer);
    mocks.envelope.mockResolvedValue(signingEnvelope);
    mocks.viewedEnvelope.mockResolvedValue(signingEnvelope);
    mocks.currentEnvelope.mockResolvedValue({ ...signingEnvelope, recipients });
    mocks.getEmailContext.mockResolvedValue({ settings: {}, organisationType: 'PERSONAL' });
    mocks.sendMail.mockResolvedValue(undefined);
    mocks.updateRecipient.mockImplementation(({ data }) => Object.assign(signer, data));

    await viewedDocument({ token: signer.token });

    expect(signer).toMatchObject({ readStatus: 'OPENED', sendStatus: 'NOT_SENT' });
    expect(mocks.sendMail).not.toHaveBeenCalled();
    expect(mocks.audit.mock.calls.map(([entry]) => entry.data.type)).toEqual([
      'DOCUMENT_VIEWED',
      'DOCUMENT_OPENED',
    ]);

    await runInvitation(true);

    expect(mocks.sendMail).toHaveBeenCalledOnce();
    expect(signer).toMatchObject({ readStatus: 'OPENED', sendStatus: 'SENT' });
    expect(mocks.audit).toHaveBeenLastCalledWith({
      data: expect.objectContaining({ type: 'EMAIL_SENT' }),
    });

    await runInvitation(true);
    expect(mocks.sendMail).toHaveBeenCalledOnce();
  });

  it('keeps ordinary hand-delivered documents marked as sent when opened', async () => {
    const signer = {
      ...recipient,
      id: 29,
      readStatus: 'NOT_OPENED',
      token: 'local-fixture-token',
      envelope: { externalId: 'ordinary-document' },
    };
    mocks.recipient.mockResolvedValue(signer);
    mocks.viewedEnvelope.mockResolvedValue(envelope);

    await viewedDocument({ token: signer.token });

    expect(mocks.updateRecipient).toHaveBeenCalledWith({
      where: { id: signer.id },
      data: { readStatus: 'OPENED', sendStatus: 'SENT' },
    });
  });

  it('does not mark an onboarding invitation as sent without a deliverable email address', async () => {
    mocks.recipient.mockResolvedValue({ ...recipient, email: 'manual-signer' });

    await runInvitation(true);

    expect(mocks.sendMail).not.toHaveBeenCalled();
    expect(mocks.updateRecipient).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('does not deliver Party A’s invitation until Party B has signed', async () => {
    const partyB = { ...recipient, id: 28, signingOrder: 1, signingStatus: 'NOT_SIGNED' };
    const partyA = {
      ...recipient,
      id: 29,
      email: 'party-a@local.test',
      name: 'Party A',
      token: 'local-fixture-token',
      signingOrder: 2,
      signingStatus: 'NOT_SIGNED',
    };
    const formalEnvelope = {
      ...envelope,
      externalId: formalExternalId,
      status: 'PENDING',
      documentMeta: { ...envelope.documentMeta, signingOrder: 'SEQUENTIAL' },
    };
    mocks.envelope.mockResolvedValue(formalEnvelope);
    mocks.recipient.mockResolvedValue(partyA);
    mocks.getEmailContext.mockResolvedValue({ settings: {}, organisationType: 'PERSONAL' });
    mocks.currentEnvelope.mockResolvedValue({ ...formalEnvelope, recipients: [partyB, partyA] });

    await expect(runInvitation(true)).resolves.toBeUndefined();
    expect(mocks.sendMail).not.toHaveBeenCalled();
    expect(mocks.updateRecipient).not.toHaveBeenCalled();

    partyB.signingStatus = 'SIGNED';
    mocks.sendMail.mockRejectedValueOnce(new Error('mail unavailable'));
    await expect(runInvitation(true)).rejects.toThrow('mail unavailable');
    expect(mocks.updateRecipient).not.toHaveBeenCalled();

    await expect(runInvitation(true)).resolves.toBeUndefined();
    expect(mocks.updateRecipient).toHaveBeenCalledWith({
      where: { id: partyA.id },
      data: { sendStatus: 'SENT' },
    });

    partyA.sendStatus = 'SENT';
    await expect(runInvitation(true)).resolves.toBeUndefined();
    expect(mocks.sendMail).toHaveBeenCalledTimes(2);
    expect(mocks.audit).toHaveBeenCalledOnce();
  });
});
