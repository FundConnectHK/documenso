import { beforeEach, describe, expect, it, vi } from 'vitest';

import { withLockedSigningSession } from './with-locked-signing-session';

const mocks = vi.hoisted(() => ({
  findEnvelope: vi.fn(),
  findRecipients: vi.fn(),
  count: vi.fn(),
}));

vi.mock('@documenso/prisma', () => {
  const tx = {
    $queryRaw: vi.fn(),
    envelope: { findUnique: mocks.findEnvelope },
    recipient: { findMany: mocks.findRecipients, count: mocks.count },
  };

  return { prisma: { $transaction: (callback: (client: typeof tx) => unknown) => callback(tx) } };
});

describe('formal onboarding signing session', () => {
  const envelope = {
    id: 'document-12',
    externalId: `service-core-formal-onboarding-v1-generic-12-${'a'.repeat(64)}`,
    status: 'PENDING',
  };
  const partyA = {
    id: 2,
    role: 'SIGNER',
    signingOrder: 2,
    signingStatus: 'NOT_SIGNED',
    token: 'local-test',
  };
  const session = { envelopeId: envelope.id, recipientId: partyA.id, token: partyA.token };
  const signField = vi.fn().mockResolvedValue('signed');

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findEnvelope.mockResolvedValue(envelope);
    mocks.findRecipients.mockResolvedValue([partyA]);
  });

  it('blocks the Party A write until the Party B signature has committed', async () => {
    mocks.count.mockResolvedValueOnce(0).mockResolvedValueOnce(1);

    await expect(withLockedSigningSession(session, signField)).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
    });
    expect(signField).not.toHaveBeenCalled();

    await expect(withLockedSigningSession(session, signField)).resolves.toBe('signed');
    expect(signField).toHaveBeenCalledOnce();
    expect(mocks.count).toHaveBeenCalledWith({
      where: {
        envelopeId: envelope.id,
        signingOrder: 1,
        role: 'SIGNER',
        signingStatus: 'SIGNED',
      },
    });
  });

  it.each([1, 2])('blocks an intent V%i even if the external ID changed before locking', async (version) => {
    mocks.findEnvelope.mockResolvedValue({
      ...envelope,
      externalId: `service-core-team-onboarding-intent-v${version}-12`,
    });

    await expect(withLockedSigningSession(session, signField)).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
    });
    expect(signField).not.toHaveBeenCalled();
  });

  it('leaves ordinary signing sessions on their existing path', async () => {
    mocks.findEnvelope.mockResolvedValue({ ...envelope, externalId: 'ordinary-document' });

    await expect(withLockedSigningSession(session, signField)).resolves.toBe('signed');
    expect(mocks.count).not.toHaveBeenCalled();
  });
});
