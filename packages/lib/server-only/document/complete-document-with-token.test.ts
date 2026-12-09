import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { completeDocumentWithToken } from './complete-document-with-token';

const mocks = vi.hoisted(() => ({
  findEnvelope: vi.fn(),
  findCompletedEnvelope: vi.fn(),
  findEnvelopeForNotification: vi.fn(),
  findFields: vi.fn(),
  findFieldsWhileLocked: vi.fn(),
  updateField: vi.fn(),
  updateDates: vi.fn(),
  storeSignature: vi.fn(),
  updateRecipient: vi.fn(),
  findNextRecipient: vi.fn(),
  isRecipientsTurn: vi.fn(),
  createAudit: vi.fn(),
  verifyRecipient: vi.fn(),
  checkRateLimit: vi.fn(),
  triggerJob: vi.fn(),
  triggerWebhook: vi.fn(),
}));

vi.mock('@documenso/prisma', () => ({
  prisma: {
    user: { findFirst: vi.fn().mockResolvedValue({ disabled: false }) },
    envelope: {
      findFirstOrThrow: mocks.findEnvelope,
      findFirst: (args: { where: { recipients?: { some?: unknown } } }) => args.where.recipients?.some ? mocks.findEnvelope(args) : mocks.findCompletedEnvelope(args),
      findUniqueOrThrow: mocks.findEnvelopeForNotification,
    },
    field: { findMany: mocks.findFields },
    recipient: { findFirst: mocks.findNextRecipient },
    documentAuditLog: { create: mocks.createAudit },
  },
}));
vi.mock('../../jobs/client', () => ({ jobs: { triggerJob: mocks.triggerJob } }));
vi.mock('../webhooks/trigger/trigger-webhook', () => ({ triggerWebhook: mocks.triggerWebhook }));
vi.mock('./send-pending-email', () => ({ sendPendingEmail: vi.fn() }));
vi.mock('./is-recipient-authorized', () => ({ isRecipientAuthorized: mocks.verifyRecipient }));
vi.mock('../rate-limit/rate-limits', () => ({
  verifyOnboardingIntentEmailRateLimit: { check: mocks.checkRateLimit },
}));
vi.mock('../../types/webhook-payload', () => ({
  ZWebhookDocumentSchema: { parse: vi.fn() },
  mapEnvelopeToWebhookDocumentPayload: vi.fn(),
}));
vi.mock('../recipient/get-is-recipient-turn', () => ({
  getIsRecipientsTurnToSign: mocks.isRecipientsTurn,
}));
vi.mock('./with-locked-signing-session', () => {
  const transaction = {
    field: {
      findMany: mocks.findFieldsWhileLocked,
      update: mocks.updateField,
      updateMany: mocks.updateDates,
    },
    signature: { upsert: mocks.storeSignature },
    recipient: { updateMany: mocks.updateRecipient },
    documentAuditLog: { create: mocks.createAudit },
  };

  return {
    withLockedSigningSession: vi.fn(
      async (
        _session: unknown,
        execute: (
          tx: typeof transaction,
          state: { envelope: { recipients: unknown[] }; recipient: unknown },
        ) => Promise<unknown>,
      ) => {
        const envelope = await mocks.findEnvelope();
        return execute(transaction, { envelope, recipient: envelope.recipients[0] });
      },
    ),
  };
});

describe('completeDocumentWithToken', () => {
  const envelope = {
    id: 'envelope_1',
    secondaryId: 'document_71',
    status: 'PENDING',
    externalId: 'service-core-tianlong-individual-fixture',
    documentMeta: null,
    authOptions: { globalAccessAuth: [], globalActionAuth: [] },
    recipients: [
      {
        id: 1,
        token: 'local-test',
        signingStatus: 'NOT_SIGNED',
        role: 'SIGNER',
        name: 'Applicant',
        email: 'applicant@example.test',
        authOptions: { accessAuth: [], actionAuth: [] },
      },
    ],
  };
  const signature = {
    id: 1,
    secondaryId: 'field_signature',
    type: 'SIGNATURE',
    inserted: true,
    customText: '',
  };
  const intent = {
    ...envelope,
    externalId: 'service-core-team-onboarding-intent-v1-71',
    authOptions: { globalAccessAuth: ['TWO_FACTOR_AUTH'], globalActionAuth: [] },
    documentMeta: { timezone: 'Asia/Hong_Kong', dateFormat: 'yyyy-MM-dd' },
  };
  const linkIntent = {
    ...intent,
    externalId: 'service-core-team-onboarding-intent-v2-71',
    authOptions: { globalAccessAuth: [], globalActionAuth: [] },
  };
  const formalPersonal = {
    ...envelope,
    userId: 11,
    externalId: `service-core-formal-onboarding-v1-personal-71-${'a'.repeat(64)}`,
    documentMeta: { signingOrder: 'SEQUENTIAL', timezone: 'Asia/Hong_Kong', dateFormat: 'yyyy-MM-dd' },
    recipients: [{ ...envelope.recipients[0], signingOrder: 1 }],
  };
  const date = {
    id: 2,
    type: 'TEXT',
    inserted: false,
    customText: '',
    fieldMeta: { type: 'text', label: '簽署日期', required: false, readOnly: true },
  };
  const emailCode = { type: 'TWO_FACTOR_AUTH', method: 'email', token: '123456' } as const;
  const intentSignature = { fieldId: signature.id, value: 'Applicant' };
  type CompleteOptions = Parameters<typeof completeDocumentWithToken>[0];
  const complete = async (
    accessAuthOptions?: CompleteOptions['accessAuthOptions'],
    submittedSignature: CompleteOptions['intentSignature'] | null = intentSignature,
  ) =>
    await completeDocumentWithToken({
      token: 'local-test',
      id: { type: 'documentId', id: 71 },
      accessAuthOptions,
      intentSignature: submittedSignature ?? undefined,
    });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.updateRecipient.mockResolvedValue({ count: 1 });
    mocks.findEnvelope.mockResolvedValue(envelope);
    mocks.verifyRecipient.mockResolvedValue(true);
    mocks.checkRateLimit.mockResolvedValue({ isLimited: false });
    mocks.triggerJob.mockResolvedValue(undefined);
    mocks.triggerWebhook.mockResolvedValue(undefined);
    mocks.isRecipientsTurn.mockResolvedValue(true);
  });

  afterEach(() => vi.useRealTimers());

  it('rejects a completion if a required signature was removed before the signing lock', async () => {
    const dates = [
      {
        id: 2,
        type: 'DATE',
        inserted: true,
        customText: '2026-12-02',
        fieldMeta: { type: 'date', label: 'Date' },
      },
      {
        id: 3,
        type: 'TEXT',
        inserted: false,
        customText: '',
        fieldMeta: { type: 'text', label: '協議生效日期', required: false, readOnly: true },
      },
    ];
    mocks.findFields.mockResolvedValue([signature, ...dates]);
    mocks.findFieldsWhileLocked.mockResolvedValue([{ ...signature, inserted: false }, ...dates]);

    await expect(complete()).rejects.toMatchObject({ code: 'UNSIGNED_FIELDS' });

    expect(mocks.findFieldsWhileLocked).toHaveBeenCalledWith({
      where: { envelopeId: 'envelope_1', recipientId: 1 },
    });
    expect(mocks.updateDates).not.toHaveBeenCalled();
    expect(mocks.updateRecipient).not.toHaveBeenCalled();
  });

  it('automatically fills the intent agreement date when the leader signs', async () => {
    const signedAt = new Date('2026-12-02T16:02:00.000Z');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(signedAt);
    mocks.findEnvelope.mockResolvedValue(intent);
    mocks.findFields.mockResolvedValue([signature, date]);
    mocks.findFieldsWhileLocked.mockResolvedValue([signature, date]);
    const stopInsideTransaction = new Error('stop after checking the signing update');
    mocks.updateRecipient.mockRejectedValueOnce(stopInsideTransaction);

    await expect(complete(emailCode)).rejects.toBe(stopInsideTransaction);
    expect(mocks.createAudit).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: 'DOCUMENT_ACCESS_AUTH_2FA_VALIDATED',
        data: {
          recipientId: 1,
          recipientName: 'Applicant',
          recipientEmail: 'applicant@example.test',
          verificationMethod: 'email',
          signatureVerified: true,
        },
      }),
    });
    expect(mocks.updateDates).toHaveBeenCalledWith({
      where: { id: { in: [date.id] } },
      data: { customText: '2026-12-03', inserted: true },
    });
    expect(mocks.storeSignature).toHaveBeenCalledWith({
      where: { fieldId: signature.id },
      create: expect.objectContaining({ fieldId: signature.id, typedSignature: intentSignature.value }),
      update: expect.objectContaining({ recipientId: 1, typedSignature: intentSignature.value }),
    });
    expect(mocks.updateRecipient).toHaveBeenCalledWith({
      where: { id: 1, signingStatus: { not: 'SIGNED' } },
      data: expect.objectContaining({ signingStatus: 'SIGNED', signedAt }),
    });
  });

  it('stops intent signing when the configured read-only date field is missing', async () => {
    mocks.findEnvelope.mockResolvedValue(intent);
    mocks.findFields.mockResolvedValue([signature]);
    mocks.findFieldsWhileLocked.mockResolvedValue([signature]);

    await expect(complete(emailCode)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(mocks.updateRecipient).not.toHaveBeenCalled();
  });

  it('closes legacy invitations without email authentication enabled', async () => {
    mocks.findEnvelope.mockResolvedValue({ ...envelope, externalId: intent.externalId });
    await expect(complete(emailCode)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(mocks.verifyRecipient).not.toHaveBeenCalled();
    expect(mocks.updateRecipient).not.toHaveBeenCalled();
  });

  it('rejects absent codes and authenticator codes before verifying intent signing', async () => {
    mocks.findEnvelope.mockResolvedValue(intent);
    await expect(complete()).rejects.toMatchObject({ code: 'TWO_FACTOR_AUTH_FAILED' });
    await expect(complete({ ...emailCode, method: 'authenticator' })).rejects.toMatchObject({
      code: 'TWO_FACTOR_AUTH_FAILED',
    });
    expect(mocks.verifyRecipient).not.toHaveBeenCalled();
    expect(mocks.updateRecipient).not.toHaveBeenCalled();
  });

  it('does not validate or commit a code when verification attempts are limited', async () => {
    mocks.findEnvelope.mockResolvedValue(intent);
    mocks.checkRateLimit.mockResolvedValue({ isLimited: true, reset: new Date() });
    await expect(complete(emailCode)).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    expect(mocks.verifyRecipient).not.toHaveBeenCalled();
    expect(mocks.updateRecipient).not.toHaveBeenCalled();
  });

  it('does not commit a signature when the recipient email code is invalid', async () => {
    mocks.findEnvelope.mockResolvedValue(intent);
    mocks.findFields.mockResolvedValue([signature, date]);
    mocks.verifyRecipient.mockResolvedValue(false);
    await expect(complete(emailCode)).rejects.toMatchObject({ code: 'TWO_FACTOR_AUTH_FAILED' });
    expect(mocks.storeSignature).not.toHaveBeenCalled();
    expect(mocks.updateRecipient).not.toHaveBeenCalled();
    expect(mocks.triggerJob).not.toHaveBeenCalled();
  });

  it('does not commit verification when the signing recipient changes before the lock', async () => {
    mocks.findEnvelope.mockResolvedValueOnce(intent).mockResolvedValueOnce({
      ...intent,
      recipients: [{ ...intent.recipients[0], email: 'new-signer@example.test' }],
    });
    mocks.findFields.mockResolvedValue([signature, date]);
    mocks.findFieldsWhileLocked.mockResolvedValue([signature, date]);

    await expect(complete(emailCode)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(mocks.createAudit).not.toHaveBeenCalled();
    expect(mocks.updateRecipient).not.toHaveBeenCalled();
  });

  it('requires a signature from this verification even if a signature was previously saved', async () => {
    mocks.findEnvelope.mockResolvedValue(intent);
    mocks.findFields.mockResolvedValue([signature, date]);

    await expect(complete(emailCode, null)).rejects.toMatchObject({ code: 'UNSIGNED_FIELDS' });
    expect(mocks.storeSignature).not.toHaveBeenCalled();
    expect(mocks.updateRecipient).not.toHaveBeenCalled();
  });

  it('completes an email-link intent with a fresh signature and no OTP verification record', async () => {
    mocks.findEnvelope.mockResolvedValue(linkIntent);
    mocks.findEnvelopeForNotification.mockResolvedValue(linkIntent);
    mocks.findCompletedEnvelope.mockResolvedValue(linkIntent);
    const unsigned = { ...signature, inserted: false };
    mocks.findFields.mockResolvedValue([unsigned, date]);
    mocks.findFieldsWhileLocked.mockResolvedValue([unsigned, date]);

    await expect(complete()).resolves.toBeUndefined();
    expect(mocks.verifyRecipient).not.toHaveBeenCalled();
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.storeSignature).toHaveBeenCalledOnce();
    expect(mocks.updateRecipient).toHaveBeenCalledOnce();
    expect(mocks.createAudit).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: 'DOCUMENT_RECIPIENT_COMPLETED',
        data: expect.objectContaining({ recipientId: 1, intentSigningMode: 'email_link' }),
      }),
    });
    expect(mocks.createAudit).not.toHaveBeenCalledWith({
      data: expect.objectContaining({ type: 'DOCUMENT_ACCESS_AUTH_2FA_VALIDATED' }),
    });
  });

  it('rejects a submitted signature for a field outside the signer scope', async () => {
    mocks.findEnvelope.mockResolvedValue(intent);
    mocks.findFields.mockResolvedValue([signature, date]);
    mocks.findFieldsWhileLocked.mockResolvedValue([signature, date]);

    await expect(complete(emailCode, { ...intentSignature, fieldId: date.id })).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
    });
    expect(mocks.storeSignature).not.toHaveBeenCalled();
    expect(mocks.updateRecipient).not.toHaveBeenCalled();
  });

  it('still queues sealing when intent signing webhook and mail notifications fail', async () => {
    mocks.findEnvelope.mockResolvedValue(intent);
    mocks.findEnvelopeForNotification.mockResolvedValue(intent);
    mocks.findCompletedEnvelope.mockResolvedValue(intent);
    const unsigned = { ...signature, inserted: false };
    mocks.findFields.mockResolvedValue([unsigned, date]);
    mocks.findFieldsWhileLocked.mockResolvedValue([unsigned, date]);
    mocks.triggerWebhook.mockRejectedValue(new Error('notification unavailable'));
    mocks.triggerJob.mockImplementation(({ name }) => {
      if (name === 'send.recipient.signed.email') {
        throw new Error('email queue unavailable');
      }
    });

    await expect(complete(emailCode)).resolves.toBeUndefined();
    expect(mocks.updateRecipient).toHaveBeenCalledOnce();
    expect(mocks.updateField).toHaveBeenCalledWith({
      where: { id: unsigned.id },
      data: { inserted: true, customText: '' },
    });
    expect(mocks.triggerJob).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'internal.seal-document' }),
    );
    expect(mocks.triggerWebhook).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'DOCUMENT_RECIPIENT_COMPLETED' }),
    );
    expect(mocks.triggerWebhook).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'DOCUMENT_SIGNED' }),
    );
  });

  it('sets only the applicant signature date and hands off despite other notification failures', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-02T15:59:00.000Z'));
    const partyBFields = [
      signature,
      { ...date, fieldMeta: { ...date.fieldMeta, label: '協議生效日期' } },
      { ...date, id: 3, type: 'DATE', inserted: true, fieldMeta: { type: 'date' } },
    ];
    mocks.findEnvelope.mockResolvedValue(formalPersonal);
    mocks.findEnvelopeForNotification.mockResolvedValue(formalPersonal);
    mocks.findFields.mockResolvedValue(partyBFields);
    mocks.findFieldsWhileLocked.mockResolvedValue(partyBFields);
    mocks.findNextRecipient.mockResolvedValue({ id: 2 });
    mocks.triggerWebhook.mockRejectedValue(new Error('notification unavailable'));

    await expect(complete()).resolves.toBeUndefined();

    expect(mocks.updateDates).toHaveBeenCalledWith({
      where: { id: { in: [3] } },
      data: { customText: '2026-12-02', inserted: true },
    });
    expect(mocks.findNextRecipient).toHaveBeenCalledWith({
      where: {
        envelopeId: formalPersonal.id,
        signingOrder: 2,
        role: 'SIGNER',
        signingStatus: 'NOT_SIGNED',
        sendStatus: 'NOT_SENT',
      },
      select: { id: true },
    });
    expect(mocks.triggerJob).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'send.signing.requested.email',
        payload: expect.objectContaining({ recipientId: 2, forceOnboardingInvite: true }),
      }),
    );
    expect(mocks.updateRecipient).toHaveBeenCalledOnce();
    expect(mocks.findCompletedEnvelope).not.toHaveBeenCalled();
  });

  it.each([false, true])('fills the effective date before sealing with platform date field present=%s', async (hasPlatformDate) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-02T16:02:00.000Z'));
    const partyAEnvelope = {
      ...formalPersonal,
      recipients: [{ ...formalPersonal.recipients[0], id: 2, signingOrder: 2 }],
    };
    const effectiveDate = { ...date, fieldMeta: { ...date.fieldMeta, label: '協議生效日期' } };
    const platformDate = {
      id: 3,
      type: 'DATE',
      inserted: true,
      customText: '2026-12-02',
      fieldMeta: { type: 'date', required: true },
    };
    const platformFields = hasPlatformDate ? [signature, platformDate] : [signature];
    mocks.findEnvelope.mockResolvedValue(partyAEnvelope);
    mocks.findEnvelopeForNotification.mockResolvedValue(partyAEnvelope);
    mocks.findCompletedEnvelope.mockResolvedValue(partyAEnvelope);
    mocks.findFields.mockResolvedValue(platformFields);
    mocks.findFieldsWhileLocked.mockResolvedValueOnce(platformFields).mockResolvedValueOnce([effectiveDate]);

    await expect(complete()).resolves.toBeUndefined();

    expect(mocks.findFieldsWhileLocked).toHaveBeenLastCalledWith({
      where: { envelopeId: formalPersonal.id, type: 'TEXT', recipient: { signingOrder: 1, role: 'SIGNER' } },
    });
    expect(mocks.updateDates).toHaveBeenCalledOnce();
    expect(mocks.updateDates).toHaveBeenCalledWith({
      where: { id: { in: hasPlatformDate ? [effectiveDate.id, platformDate.id] : [effectiveDate.id] } },
      data: { customText: '2026-12-03', inserted: true },
    });
    expect(mocks.findNextRecipient).not.toHaveBeenCalled();
    expect(mocks.triggerJob).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'internal.seal-document' }),
    );
  });
});
