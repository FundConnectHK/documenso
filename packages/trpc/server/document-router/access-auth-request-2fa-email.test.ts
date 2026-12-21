import { pino } from 'pino';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { signEnvelopeFieldRoute } from '../envelope-router/sign-envelope-field';
import { router } from '../trpc';
import { accessAuthRequest2FAEmailRoute } from './access-auth-request-2fa-email';

const mocks = vi.hoisted(() => ({
  findEnvelope: vi.fn(),
  findRecipient: vi.fn(),
  findField: vi.fn(),
  checkLimit: vi.fn(),
  sendCode: vi.fn(),
  sign: vi.fn(),
}));

vi.mock('@documenso/prisma', () => ({
  prisma: {
    envelope: { findFirst: mocks.findEnvelope },
    recipient: { findFirst: mocks.findRecipient },
    field: { findFirst: mocks.findField },
    $transaction: mocks.sign,
  },
}));
vi.mock('@documenso/lib/server-only/rate-limit/rate-limits', () => ({
  request2FAEmailRateLimit: { check: mocks.checkLimit },
}));
vi.mock('@documenso/lib/server-only/2fa/email/send-2fa-token-email', () => ({
  send2FATokenEmail: mocks.sendCode,
}));
vi.mock('@documenso/lib/server-only/document/with-locked-signing-session', () => ({
  withLockedSigningSession: mocks.sign,
}));

const caller = router({
  requestCode: accessAuthRequest2FAEmailRoute,
  signField: signEnvelopeFieldRoute,
}).createCaller({
  req: new Request('http://localhost/'),
  res: new Response(),
  user: null,
  session: null,
  teamId: undefined,
  metadata: { auth: null, source: 'app', requestMetadata: { ipAddress: '127.0.0.1' } },
  logger: pino({ enabled: false }),
});

const token = 'local-signing-invite';
const recipient = {
  id: 13,
  token,
  email: 'signer@example.test',
  signingStatus: 'NOT_SIGNED',
  role: 'SIGNER',
  authOptions: { accessAuth: [], actionAuth: [] },
};
const envelope = {
  id: 'envelope_13',
  internalVersion: 2,
  status: 'PENDING',
  authOptions: { globalAccessAuth: ['TWO_FACTOR_AUTH'], globalActionAuth: [] },
  recipients: [recipient],
};

describe('recipient signing routes', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.checkLimit.mockResolvedValue({ isLimited: false });
  });

  it.each([1, 2])(
    'prevents signing codes and field writes for V%i team intent',
    async (version) => {
      const intent = {
        ...envelope,
        externalId: 'service-core-team-onboarding-intent-v' + version + '-71',
        authOptions:
          version === 1 ? envelope.authOptions : { globalAccessAuth: [], globalActionAuth: [] },
      };
      mocks.findEnvelope.mockResolvedValue(intent);
      mocks.findRecipient.mockResolvedValue(recipient);
      mocks.findField.mockResolvedValue({
        envelope: intent,
        recipient,
        recipientId: recipient.id,
        type: 'SIGNATURE',
      });

      await expect(caller.requestCode({ token })).rejects.toMatchObject({
        cause: { code: 'INVALID_REQUEST' },
      });
      await expect(
        caller.signField({
          token,
          fieldId: 5,
          fieldValue: { type: 'SIGNATURE', value: 'Test signer' },
        }),
      ).rejects.toMatchObject({ cause: { code: 'INVALID_REQUEST' } });
      expect(mocks.sendCode).not.toHaveBeenCalled();
      expect(mocks.sign).not.toHaveBeenCalled();
    },
  );

  it('keeps ordinary signing codes subject to the existing delivery limit', async () => {
    const expiresAt = new Date(Date.now() + 60_000);
    mocks.findEnvelope.mockResolvedValue({ ...envelope, externalId: null });
    mocks.sendCode.mockResolvedValue(expiresAt);
    mocks.checkLimit.mockResolvedValueOnce({ isLimited: true, reset: expiresAt });
    await expect(caller.requestCode({ token })).rejects.toMatchObject({
      cause: { code: 'TOO_MANY_REQUESTS' },
    });
    expect(mocks.sendCode).not.toHaveBeenCalled();

    await expect(caller.requestCode({ token })).resolves.toEqual({ success: true, expiresAt });
    expect(mocks.sendCode).toHaveBeenCalledWith({
      token,
      ip: '127.0.0.1',
      envelopeId: envelope.id,
    });
  });
});
