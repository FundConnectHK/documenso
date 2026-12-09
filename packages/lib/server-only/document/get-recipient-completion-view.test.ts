import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getRecipientCompletionView } from './get-recipient-completion-view';

const mocks = vi.hoisted(() => ({
  findRecipient: vi.fn(),
  findNameField: vi.fn(),
  findSignature: vi.fn(),
  findItems: vi.fn(),
  isRecipientAuthorized: vi.fn(),
}));

vi.mock('@documenso/prisma', () => ({
  prisma: {
    recipient: { findFirst: mocks.findRecipient },
    field: { findFirst: mocks.findNameField },
    signature: { findFirst: mocks.findSignature },
    envelopeItem: { findMany: mocks.findItems },
  },
}));
vi.mock('./is-recipient-authorized', () => ({
  isRecipientAuthorized: mocks.isRecipientAuthorized,
}));

const recipient = {
  id: 10,
  envelopeId: 'envelope_1',
  name: 'Fixture Signer',
  email: 'signer@example.test',
  signingStatus: 'SIGNED',
  documentDeletedAt: null,
  authOptions: { accessAuth: [], actionAuth: [] },
  envelope: {
    user: { disabled: false },
    title: 'Private title',
    type: 'DOCUMENT',
    status: 'COMPLETED',
    deletedAt: null,
    signingRevokedAt: null,
    authOptions: { globalAccessAuth: [], globalActionAuth: [] },
    _count: { recipients: 0 },
  },
};
const token = 'recipient-fixture';

beforeEach(() => {
  vi.resetAllMocks();
  mocks.findRecipient.mockResolvedValue(recipient);
  mocks.isRecipientAuthorized.mockResolvedValue(true);
  mocks.findSignature.mockResolvedValue({ typedSignature: 'Fixture Signer', signatureImageAsBase64: null });
  mocks.findItems.mockResolvedValue([{ id: 'item_1', title: 'Contract' }]);
});

describe('recipient completion view', () => {
  it('keeps signed documents and identity data server-only for a 2FA recipient', async () => {
    mocks.findRecipient.mockResolvedValue({
      ...recipient,
      envelope: {
        ...recipient.envelope,
        authOptions: { globalAccessAuth: ['TWO_FACTOR_AUTH'], globalActionAuth: [] },
        qrToken: 'private-fixture',
        documentData: 'inline-pdf-fixture',
      },
    });

    expect(await getRecipientCompletionView({ token })).toEqual({
      isDocumentAccessValid: true,
      signedPdfAccess: 'email_attachment',
      status: 'completed',
      details: null,
      files: [],
    });
    expect(mocks.findSignature).not.toHaveBeenCalled();
    expect(mocks.findItems).not.toHaveBeenCalled();
  });

  it('shows a generic sign-in prompt when 2FA and account authorization apply', async () => {
    mocks.isRecipientAuthorized.mockResolvedValue(false);
    mocks.findRecipient.mockResolvedValue({
      ...recipient,
      authOptions: { accessAuth: ['ACCOUNT', 'TWO_FACTOR_AUTH'], actionAuth: [] },
    });

    expect(await getRecipientCompletionView({ token })).toEqual({
      isDocumentAccessValid: false,
      recipientEmail: undefined,
    });
    expect(mocks.findSignature).not.toHaveBeenCalled();
  });

  it('returns an authorized ordinary signer only their signature and download metadata', async () => {
    mocks.findItems.mockResolvedValue([
      { id: 'item_1', title: 'Contract', documentData: 'private-fixture' },
    ]);

    expect(await getRecipientCompletionView({ token })).toEqual({
      isDocumentAccessValid: true,
      signedPdfAccess: 'downloadable',
      status: 'completed',
      details: {
        title: 'Private title',
        recipientName: 'Fixture Signer',
        signature: { typedSignature: 'Fixture Signer', signatureImageAsBase64: null },
      },
      files: [{ id: 'item_1', title: 'Contract', url: '/sign/recipient-fixture/download/item_1' }],
    });
  });

  it.each([
    [0, 'sealing'],
    [1, 'signed'],
  ])('keeps the PDF link hidden while %i other recipients have not signed', async (recipients, status) => {
    mocks.findRecipient.mockResolvedValue({
      ...recipient,
      envelope: { ...recipient.envelope, status: 'PENDING', _count: { recipients } },
    });

    expect(await getRecipientCompletionView({ token })).toMatchObject({ status, files: [] });
    expect(mocks.findItems).not.toHaveBeenCalled();
  });
});
