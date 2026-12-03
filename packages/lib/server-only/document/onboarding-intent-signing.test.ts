import { describe, expect, it, vi } from 'vitest';

import type { TDocumentAuthOptions, TRecipientAuthOptions } from '../../types/document-auth';
import {
  assertOnboardingIntentFieldsRequireCompletion,
  getOnboardingIntentSigningMode,
  hasOnboardingIntentSigningAccess,
  hasOnboardingIntentSigningProof,
} from './onboarding-intent-signing';

const findFirst = vi.hoisted(() => vi.fn());
vi.mock('@documenso/prisma', () => ({ prisma: { documentAuditLog: { findFirst } } }));

const noDocumentAuth: TDocumentAuthOptions = { globalAccessAuth: [], globalActionAuth: [] };
const noRecipientAuth: TRecipientAuthOptions = { accessAuth: [], actionAuth: [] };

const signer = {
  id: 10,
  role: 'SIGNER',
  signingStatus: 'SIGNED',
  email: 'responsible-person@example.test',
  authOptions: noRecipientAuth,
} as const;
const document = {
  envelopeId: 'envelope_intent',
  externalId: 'service-core-team-onboarding-intent-v1-10',
  recipients: [signer],
};
const emailLink = { ...document, externalId: 'service-core-team-onboarding-intent-v2-10' };

describe('onboarding intent signing proof', () => {
  it('limits both intent modes to atomic completion and leaves ordinary documents alone', () => {
    for (const intent of [document, emailLink]) {
      expect(() => assertOnboardingIntentFieldsRequireCompletion(intent)).toThrow(
        'Onboarding intent agreement fields can only be signed during verified completion',
      );
    }
    expect(() => assertOnboardingIntentFieldsRequireCompletion({ externalId: 'normal' })).not.toThrow();
  });

  it('requires the effective method to match the designated signing mode', () => {
    const envelope = {
      externalId: document.externalId,
      authOptions: {
        ...noDocumentAuth,
        globalAccessAuth: ['TWO_FACTOR_AUTH'],
      } satisfies TDocumentAuthOptions,
    };
    expect(getOnboardingIntentSigningMode(envelope.externalId)).toBe('email_otp');
    expect(getOnboardingIntentSigningMode(emailLink.externalId)).toBe('email_link');
    expect(getOnboardingIntentSigningMode('service-core-team-onboarding-intent-v3-10')).toBeNull();
    expect(hasOnboardingIntentSigningAccess(envelope, signer)).toBe(true);
    expect(hasOnboardingIntentSigningAccess({ ...envelope, authOptions: noDocumentAuth }, signer)).toBe(false);
    expect(hasOnboardingIntentSigningAccess({ ...envelope, externalId: emailLink.externalId }, signer)).toBe(false);
    expect(hasOnboardingIntentSigningAccess({ ...emailLink, authOptions: noDocumentAuth }, signer)).toBe(true);
    expect(
      hasOnboardingIntentSigningAccess(envelope, {
        ...signer,
        authOptions: { ...noRecipientAuth, accessAuth: ['ACCOUNT'] },
      }),
    ).toBe(false);
    expect(
      hasOnboardingIntentSigningAccess({ ...emailLink, authOptions: noDocumentAuth }, {
        ...signer,
        authOptions: { ...noRecipientAuth, actionAuth: ['PASSWORD'] },
      }),
    ).toBe(false);
  });

  it('requires the committed email-link signing evidence for the exact recipient', async () => {
    findFirst.mockReset().mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'audit_link' });
    await expect(hasOnboardingIntentSigningProof(emailLink)).resolves.toBe(false);
    await expect(hasOnboardingIntentSigningProof(emailLink)).resolves.toBe(true);
    expect(findFirst).toHaveBeenCalledWith({
      where: {
        envelopeId: emailLink.envelopeId,
        type: 'DOCUMENT_RECIPIENT_COMPLETED',
        AND: [
          { data: { path: ['recipientId'], equals: signer.id } },
          { data: { path: ['recipientEmail'], equals: signer.email } },
          { data: { path: ['intentSigningMode'], equals: 'email_link' } },
        ],
      },
      select: { id: true },
    });
  });

  it('requires a committed email-verification audit for the exact signed recipient', async () => {
    findFirst.mockReset().mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'audit_email' });
    await expect(hasOnboardingIntentSigningProof(document)).resolves.toBe(false);
    await expect(hasOnboardingIntentSigningProof(document)).resolves.toBe(true);
    expect(findFirst).toHaveBeenCalledWith({
      where: {
        envelopeId: document.envelopeId,
        type: 'DOCUMENT_ACCESS_AUTH_2FA_VALIDATED',
        AND: [
          { data: { path: ['recipientId'], equals: signer.id } },
          { data: { path: ['recipientEmail'], equals: signer.email } },
          { data: { path: ['verificationMethod'], equals: 'email' } },
          { data: { path: ['signatureVerified'], equals: true } },
        ],
      },
      select: { id: true },
    });
  });

  it('cannot use a code-validation record in place of a committed signature', async () => {
    findFirst.mockReset().mockResolvedValue({ id: 'audit_email' });
    await expect(
      hasOnboardingIntentSigningProof({
        ...document,
        recipients: [{ ...signer, signingStatus: 'NOT_SIGNED' }],
      }),
    ).resolves.toBe(false);
    expect(findFirst).not.toHaveBeenCalled();
  });
});
