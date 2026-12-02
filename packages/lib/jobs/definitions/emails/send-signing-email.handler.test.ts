import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { JobRunIO } from '../../client/_internal/job';
import { run } from './send-signing-email.handler';

const mocks = vi.hoisted(() => ({
  envelope: vi.fn(),
  recipient: vi.fn(),
  getEmailContext: vi.fn(),
  sendMail: vi.fn(),
}));

vi.mock('@documenso/prisma', () => ({
  prisma: {
    user: { findFirstOrThrow: vi.fn().mockResolvedValue({ id: 17 }) },
    envelope: { findFirstOrThrow: mocks.envelope },
    recipient: { findFirstOrThrow: mocks.recipient },
  },
}));
vi.mock('@documenso/email/mailer', () => ({ mailer: { sendMail: mocks.sendMail } }));
vi.mock('@documenso/email/templates/document-invite', () => ({ default: vi.fn() }));
vi.mock('@lingui/core/macro', () => ({ msg: vi.fn(), t: vi.fn() }));
vi.mock('../../../client-only/providers/i18n-server', () => ({ getI18nInstance: vi.fn() }));
vi.mock('../../../server-only/email/get-email-context', () => ({
  getEmailContext: mocks.getEmailContext,
}));

const externalId = `service-core-tianlong-individual-v2-123-${'a'.repeat(64)}`;
const stopBeforeEmail = new Error('Stop before rendering or delivery');
const envelope = {
  id: 'envelope_1',
  externalId,
  documentMeta: { distributionMethod: 'NONE', emailSettings: { recipientSigningRequest: false } },
  signingRevokedAt: null,
};
const recipient = { envelopeId: envelope.id, role: 'SIGNER', sendStatus: 'NOT_SENT' };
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
    mocks.envelope.mockResolvedValue(envelope);
    mocks.recipient.mockResolvedValue(recipient);
    mocks.getEmailContext.mockRejectedValue(stopBeforeEmail);
  });

  it('processes a verified onboarding invitation even when template emails are disabled', async () => {
    await expect(runInvitation(true)).rejects.toBe(stopBeforeEmail);
    expect(mocks.getEmailContext).toHaveBeenCalledOnce();
    expect(mocks.sendMail).not.toHaveBeenCalled();
  });

  it('leaves normal documents governed by their own template settings', async () => {
    await expect(runInvitation(false)).resolves.toBeUndefined();
    mocks.envelope.mockResolvedValue({ ...envelope, externalId: 'ordinary-document' });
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
});
