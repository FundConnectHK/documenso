import { beforeEach, describe, expect, it, vi } from 'vitest';

import { revokeDocumentSigning } from './revoke-document-signing';

const mocks = vi.hoisted(() => ({
  lock: vi.fn(),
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
        $queryRaw: mocks.lock,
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
const revoke = (target = envelope) =>
  revokeDocumentSigning({
    id: { type: 'envelopeId', id: target.id },
    userId: target.userId,
    teamId: target.teamId,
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

const formalEnvelope = {
  ...envelope,
  id: 'envelope_formal',
  externalId: `service-core-formal-onboarding-v1-generic-42-${'a'.repeat(64)}`,
  status: 'PENDING',
};
const applicant = { ...signer, signingStatus: 'SIGNED' };
const platform = { ...signer, id: signer.id + 1 };

describe('revokeDocumentSigning for formal onboarding', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.findEnvelope.mockResolvedValue({ ...formalEnvelope, recipients: [applicant, platform] });
  });

  it('leaves a newly countersigned formal document eligible for the seal job', async () => {
    mocks.findLockedEnvelope.mockImplementation(async () => {
      expect(mocks.lock).toHaveBeenCalledTimes(2);
      return {
        ...formalEnvelope,
        recipients: [applicant, { ...platform, signingStatus: 'SIGNED' }],
      };
    });

    await revoke(formalEnvelope);

    expect(mocks.updateEnvelope).not.toHaveBeenCalled();
    expect(mocks.expireRecipients).not.toHaveBeenCalled();
    expect(mocks.createAuditLogs).not.toHaveBeenCalled();
  });

  it('still revokes the unsigned counterparty when revocation gets the lock first', async () => {
    mocks.findLockedEnvelope.mockResolvedValue({
      ...formalEnvelope,
      recipients: [applicant, platform],
    });

    await revoke(formalEnvelope);

    expect(mocks.updateEnvelope).toHaveBeenCalledExactlyOnceWith({
      where: { id: formalEnvelope.id },
      data: { signingRevokedAt: expect.any(Date) },
    });
    expect(mocks.expireRecipients).toHaveBeenCalledExactlyOnceWith({
      where: { id: { in: [platform.id] } },
      data: { expiresAt: expect.any(Date), expirationNotifiedAt: expect.any(Date) },
    });
  });
});
