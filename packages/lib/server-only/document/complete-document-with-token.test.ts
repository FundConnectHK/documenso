import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { completeDocumentWithToken } from './complete-document-with-token';

const mocks = vi.hoisted(() => ({
  findEnvelope: vi.fn(),
  findCompletedEnvelope: vi.fn(),
  findEnvelopeForNotification: vi.fn(),
  findFields: vi.fn(),
  findFieldsWhileLocked: vi.fn(),
  updateDates: vi.fn(),
  storeSignature: vi.fn(),
  updateRecipient: vi.fn(),
  findNextRecipient: vi.fn(),
  findPendingRecipient: vi.fn(),
  sendPendingEmail: vi.fn(),
  isRecipientsTurn: vi.fn(),
  createAudit: vi.fn(),
  verifyRecipient: vi.fn(),
  triggerJob: vi.fn(),
  triggerWebhook: vi.fn(),
}));

vi.mock('@documenso/prisma', () => ({
  prisma: {
    envelope: {
      findFirstOrThrow: mocks.findEnvelope,
      findFirst: mocks.findCompletedEnvelope,
      findUniqueOrThrow: mocks.findEnvelopeForNotification,
    },
    field: { findMany: mocks.findFields },
    recipient: { findFirst: mocks.findNextRecipient },
    documentAuditLog: { create: mocks.createAudit },
  },
}));
vi.mock('../../jobs/client', () => ({ jobs: { triggerJob: mocks.triggerJob } }));
vi.mock('../webhooks/trigger/trigger-webhook', () => ({ triggerWebhook: mocks.triggerWebhook }));
vi.mock('./send-pending-email', () => ({ sendPendingEmail: mocks.sendPendingEmail }));
vi.mock('./is-recipient-authorized', () => ({ isRecipientAuthorized: mocks.verifyRecipient }));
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
      updateMany: mocks.updateDates,
    },
    signature: { upsert: mocks.storeSignature },
    recipient: { update: mocks.updateRecipient, findFirst: mocks.findPendingRecipient },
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
  const emailProtected = {
    ...envelope,
    externalId: null,
    authOptions: { globalAccessAuth: ['TWO_FACTOR_AUTH'], globalActionAuth: [] },
  };
  const formalPersonal = {
    ...envelope,
    userId: 11,
    externalId: `service-core-formal-onboarding-v1-personal-71-${'a'.repeat(64)}`,
    documentMeta: {
      signingOrder: 'SEQUENTIAL',
      timezone: 'Asia/Hong_Kong',
      dateFormat: 'yyyy-MM-dd',
    },
    recipients: [{ ...envelope.recipients[0], signingOrder: 1 }],
  };
  const effectiveDateField = {
    id: 2,
    type: 'TEXT',
    inserted: false,
    customText: '',
    fieldMeta: { type: 'text', label: '協議生效日期', required: false, readOnly: true },
  };
  const emailCode = { type: 'TWO_FACTOR_AUTH', method: 'email', token: '123456' } as const;
  type CompleteOptions = Parameters<typeof completeDocumentWithToken>[0];
  const complete = async (accessAuthOptions?: CompleteOptions['accessAuthOptions']) =>
    await completeDocumentWithToken({
      token: 'local-test',
      id: { type: 'documentId', id: 71 },
      accessAuthOptions,
    });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('NEXT_PRIVATE_SIGNING_MAIL_MODE', 'strict');
    vi.stubEnv('NEXT_PRIVATE_SIGNING_MAIL_SENDERS', '{"54":[11]}');
    mocks.findPendingRecipient.mockResolvedValue(null);
    mocks.sendPendingEmail.mockResolvedValue(undefined);
    mocks.findEnvelope.mockResolvedValue(envelope);
    mocks.verifyRecipient.mockResolvedValue(true);
    mocks.triggerJob.mockResolvedValue(undefined);
    mocks.triggerWebhook.mockResolvedValue(undefined);
    mocks.isRecipientsTurn.mockResolvedValue(true);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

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

  it.each([
    { version: 1, source: emailProtected, auth: emailCode },
    { version: 2, source: envelope, auth: undefined },
  ])(
    'rejects retired V$version invitations before verification or signing',
    async ({ version, source, auth }) => {
      mocks.findEnvelope.mockResolvedValue({
        ...source,
        externalId: 'service-core-team-onboarding-intent-v' + version + '-71',
      });

      await expect(complete(auth)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

      expect(mocks.findFields).not.toHaveBeenCalled();
      expect(mocks.verifyRecipient).not.toHaveBeenCalled();
      expect(mocks.storeSignature).not.toHaveBeenCalled();
      expect(mocks.updateRecipient).not.toHaveBeenCalled();
      expect(mocks.createAudit).not.toHaveBeenCalled();
      expect(mocks.triggerWebhook).not.toHaveBeenCalled();
      expect(mocks.triggerJob).not.toHaveBeenCalled();
    },
  );

  it('still validates ordinary email-protected signatures before sealing', async () => {
    mocks.findEnvelope.mockResolvedValue(emailProtected);
    mocks.findEnvelopeForNotification.mockResolvedValue(emailProtected);
    mocks.findCompletedEnvelope.mockResolvedValue(emailProtected);

    mocks.findFields.mockResolvedValue([signature]);
    mocks.findFieldsWhileLocked.mockResolvedValue([signature]);

    await expect(complete()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    mocks.verifyRecipient.mockResolvedValueOnce(false);
    await expect(complete(emailCode)).rejects.toMatchObject({ code: 'TWO_FACTOR_AUTH_FAILED' });
    expect(mocks.updateRecipient).not.toHaveBeenCalled();
    expect(mocks.triggerJob).not.toHaveBeenCalled();

    await expect(complete(emailCode)).resolves.toBeUndefined();
    expect(mocks.createAudit).toHaveBeenCalledWith({
      data: expect.objectContaining({ type: 'DOCUMENT_ACCESS_AUTH_2FA_VALIDATED' }),
    });
    expect(mocks.updateRecipient).toHaveBeenCalledOnce();
    expect(mocks.triggerJob).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'internal.seal-document' }),
    );
  });

  it('hands off without marking delivery when other notifications fail', async () => {
    const ordinary = { ...formalPersonal, teamId: 54, externalId: null };
    mocks.findEnvelope.mockResolvedValue(ordinary);
    mocks.findEnvelopeForNotification.mockResolvedValue(ordinary);
    mocks.findFieldsWhileLocked.mockResolvedValue([signature]);
    mocks.findFields.mockResolvedValue([signature]);
    mocks.findPendingRecipient.mockResolvedValue({ id: 2 });
    mocks.triggerWebhook.mockRejectedValue(new Error('webhook unavailable'));
    mocks.sendPendingEmail.mockRejectedValue(new Error('pending notification denied'));

    await expect(complete()).resolves.toBeUndefined();

    expect(mocks.sendPendingEmail).toHaveBeenCalledOnce();
    expect(mocks.triggerJob).toHaveBeenCalledWith({
      name: 'send.signing.requested.email',
      payload: expect.objectContaining({ documentId: 71, recipientId: 2, userId: 11 }),
    });
    expect(mocks.updateRecipient).toHaveBeenCalledOnce();
    expect(mocks.findCompletedEnvelope).not.toHaveBeenCalled();
  });

  it('saves a dictated next address without claiming delivery when the queue fails', async () => {
    const ordinary = {
      ...formalPersonal,
      externalId: null,
      documentMeta: { ...formalPersonal.documentMeta, allowDictateNextSigner: true },
    };
    const nextSigner = { name: 'Signer', email: 'next@example.test' };
    mocks.findEnvelope.mockResolvedValue(ordinary);
    mocks.findEnvelopeForNotification.mockResolvedValue(ordinary);
    mocks.findFieldsWhileLocked.mockResolvedValue([signature]);
    mocks.findFields.mockResolvedValue([signature]);
    mocks.findPendingRecipient.mockResolvedValue({ id: 2, name: '', email: '', role: 'SIGNER' });
    mocks.triggerJob.mockRejectedValue(new Error('queue unavailable'));

    await expect(
      completeDocumentWithToken({
        token: 'local-test',
        id: { type: 'documentId', id: 71 },
        nextSigner,
      }),
    ).resolves.toBeUndefined();

    expect(mocks.updateRecipient).toHaveBeenLastCalledWith({
      where: { id: 2 },
      data: { ...nextSigner, sendStatus: 'NOT_SENT' },
    });
    expect(mocks.triggerJob).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'send.signing.requested.email' }),
    );
  });

  it('does not queue a handoff when the document disables email distribution', async () => {
    const ordinary = {
      ...formalPersonal,
      externalId: null,
      documentMeta: { ...formalPersonal.documentMeta, distributionMethod: 'NONE' },
    };
    mocks.findEnvelope.mockResolvedValue(ordinary);
    mocks.findEnvelopeForNotification.mockResolvedValue(ordinary);
    mocks.findFieldsWhileLocked.mockResolvedValue([signature]);
    mocks.findFields.mockResolvedValue([signature]);
    mocks.findPendingRecipient.mockResolvedValue({ id: 2 });

    await expect(complete()).resolves.toBeUndefined();

    expect(mocks.updateRecipient).toHaveBeenCalledOnce();
    expect(mocks.triggerJob).not.toHaveBeenCalledWith(
      expect.objectContaining({ name: 'send.signing.requested.email' }),
    );
  });

  it('seals after the last signature even when the owner job and webhooks fail', async () => {
    mocks.findEnvelope.mockResolvedValue({ ...envelope, externalId: null });
    mocks.findFieldsWhileLocked.mockResolvedValue([signature]);
    mocks.findFields.mockResolvedValue([signature]);
    mocks.findCompletedEnvelope.mockResolvedValue(envelope);
    mocks.findEnvelopeForNotification.mockResolvedValue(envelope);
    mocks.triggerWebhook.mockRejectedValue(new Error('webhook unavailable'));
    mocks.triggerJob.mockImplementation(async ({ name }) =>
      name === 'send.recipient.signed.email'
        ? Promise.reject(new Error('queue unavailable'))
        : Promise.resolve(),
    );

    await expect(complete()).resolves.toBeUndefined();

    expect(mocks.triggerJob).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'internal.seal-document' }),
    );
    expect(mocks.sendPendingEmail).not.toHaveBeenCalled();
  });

  it('does not commit a signature when the recipient changes before the lock', async () => {
    mocks.findEnvelope.mockResolvedValueOnce(envelope).mockResolvedValueOnce({
      ...envelope,
      recipients: [{ ...envelope.recipients[0], email: 'new-signer@example.test' }],
    });
    mocks.findFields.mockResolvedValue([signature]);

    await expect(complete()).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(mocks.createAudit).not.toHaveBeenCalled();
    expect(mocks.updateRecipient).not.toHaveBeenCalled();
  });

  it('sets only the applicant signature date and hands off despite other notification failures', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-02T15:59:00.000Z'));
    const partyBFields = [
      signature,
      effectiveDateField,
      { ...effectiveDateField, id: 3, type: 'DATE', inserted: true, fieldMeta: { type: 'date' } },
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

  it.each([false, true])(
    'fills the effective date before sealing with platform date field present=%s',
    async (hasPlatformDate) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-02T16:02:00.000Z'));
      const partyAEnvelope = {
        ...formalPersonal,
        recipients: [{ ...formalPersonal.recipients[0], id: 2, signingOrder: 2 }],
      };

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
      mocks.findFieldsWhileLocked
        .mockResolvedValueOnce(platformFields)
        .mockResolvedValueOnce([effectiveDateField]);

      await expect(complete()).resolves.toBeUndefined();

      expect(mocks.findFieldsWhileLocked).toHaveBeenLastCalledWith({
        where: {
          envelopeId: formalPersonal.id,
          type: 'TEXT',
          recipient: { signingOrder: 1, role: 'SIGNER' },
        },
      });
      expect(mocks.updateDates).toHaveBeenCalledOnce();
      expect(mocks.updateDates).toHaveBeenCalledWith({
        where: {
          id: {
            in: hasPlatformDate
              ? [effectiveDateField.id, platformDate.id]
              : [effectiveDateField.id],
          },
        },
        data: { customText: '2026-12-03', inserted: true },
      });
      expect(mocks.findNextRecipient).not.toHaveBeenCalled();
      expect(mocks.triggerJob).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'internal.seal-document' }),
      );
    },
  );
});
