import { describe, expect, it, vi } from 'vitest';

import { completeDocumentWithToken } from './complete-document-with-token';

const mocks = vi.hoisted(() => ({
  findEnvelope: vi.fn(),
  findFields: vi.fn(),
  findFieldsWhileLocked: vi.fn(),
  updateDates: vi.fn(),
  updateRecipient: vi.fn(),
}));

vi.mock('@documenso/prisma', () => ({
  prisma: {
    envelope: { findFirstOrThrow: mocks.findEnvelope },
    field: { findMany: mocks.findFields },
  },
}));
vi.mock('../../jobs/client', () => ({ jobs: { triggerJob: vi.fn() } }));
vi.mock('../webhooks/trigger/trigger-webhook', () => ({ triggerWebhook: vi.fn() }));
vi.mock('./send-pending-email', () => ({ sendPendingEmail: vi.fn() }));
vi.mock('./is-recipient-authorized', () => ({ isRecipientAuthorized: vi.fn() }));
vi.mock('../recipient/get-is-recipient-turn', () => ({ getIsRecipientsTurnToSign: vi.fn() }));
vi.mock('./with-locked-signing-session', () => {
  const transaction = {
    field: { findMany: mocks.findFieldsWhileLocked, updateMany: mocks.updateDates },
    recipient: { update: mocks.updateRecipient },
  };

  return {
    withLockedSigningSession: vi.fn(
      async (_session: unknown, execute: (tx: typeof transaction) => Promise<unknown>) =>
        execute(transaction),
    ),
  };
});

describe('completeDocumentWithToken', () => {
  it('rejects a completion if a required signature was removed before the signing lock', async () => {
    mocks.findEnvelope.mockResolvedValue({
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
    });
    const signature = { id: 1, type: 'SIGNATURE', inserted: true, customText: '' };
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

    await expect(
      completeDocumentWithToken({
        token: 'local-test',
        id: { type: 'documentId', id: 71 },
      }),
    ).rejects.toMatchObject({ code: 'UNSIGNED_FIELDS' });

    expect(mocks.findFieldsWhileLocked).toHaveBeenCalledWith({
      where: { envelopeId: 'envelope_1', recipientId: 1 },
    });
    expect(mocks.updateDates).not.toHaveBeenCalled();
    expect(mocks.updateRecipient).not.toHaveBeenCalled();
  });
});
