import { beforeEach, describe, expect, it, vi } from 'vitest';

import { revokeDocumentSigning } from './revoke-document-signing';

const mocks = vi.hoisted(() => ({
  findEnvelope: vi.fn(),
  findLockedEnvelope: vi.fn(),
  updateEnvelope: vi.fn(),
  expireRecipients: vi.fn(),
  createAuditLogs: vi.fn(),
}));

vi.mock('@documenso/prisma', () => ({
  prisma: {
    envelope: { findUnique: mocks.findEnvelope },
    $transaction: (run: (tx: unknown) => Promise<unknown>) =>
      run({
        $queryRaw: vi.fn(),
        envelope: { findUnique: mocks.findLockedEnvelope, update: mocks.updateEnvelope },
        recipient: { updateMany: mocks.expireRecipients },
        documentAuditLog: { createMany: mocks.createAuditLogs },
      }),
  },
}));
vi.mock('../team/get-member-roles', () => ({ getMemberRoles: vi.fn() }));

const envelope = {
  id: 'envelope_intent',
  externalId: 'service-core-team-onboarding-intent-v1-12',
  userId: 10,
  teamId: 1,
  signingRevokedAt: null,
};
const signer = {
  id: 13,
  role: 'SIGNER',
  signingStatus: 'NOT_SIGNED',
  expiresAt: null,
  name: 'Signing representative',
  email: 'representative@example.test',
};
const revoke = () =>
  revokeDocumentSigning({
    id: { type: 'envelopeId', id: envelope.id },
    userId: envelope.userId,
    teamId: envelope.teamId,
    requestMetadata: { requestMetadata: {}, source: 'apiV2', auth: 'api' },
  });

describe('revokeDocumentSigning for onboarding intent', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.findEnvelope.mockResolvedValue({ ...envelope, recipients: [signer] });
  });

  it('preserves the signature that committed before the revocation acquired its lock', async () => {
    mocks.findLockedEnvelope.mockResolvedValue({
      ...envelope,
      recipients: [{ ...signer, signingStatus: 'SIGNED' }],
    });

    await revoke();

    expect(mocks.updateEnvelope).not.toHaveBeenCalled();
    expect(mocks.expireRecipients).not.toHaveBeenCalled();
    expect(mocks.createAuditLogs).not.toHaveBeenCalled();
  });

  it('revokes an unsigned intent agreement before another request can complete it', async () => {
    mocks.findLockedEnvelope.mockResolvedValue({ ...envelope, recipients: [signer] });

    await revoke();

    expect(mocks.updateEnvelope).toHaveBeenCalledWith({
      where: { id: envelope.id },
      data: { signingRevokedAt: expect.any(Date) },
    });
    expect(mocks.expireRecipients).toHaveBeenCalledWith({
      where: { id: { in: [signer.id] } },
      data: { expiresAt: expect.any(Date), expirationNotifiedAt: expect.any(Date) },
    });
  });
});
