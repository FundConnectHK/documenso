import { DocumentDataType, DocumentStatus, RecipientRole, SigningStatus } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { JobRunIO } from '../../client/_internal/job';
import { run } from './seal-document.handler';

const mocks = vi.hoisted(() => ({
  findEnvelope: vi.fn(),
  publish: vi.fn(),
  findUnattachedData: vi.fn(),
  deleteData: vi.fn(),
  deleteFile: vi.fn(),
  attachData: vi.fn(),
  transaction: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('@documenso/prisma', () => ({
  prisma: {
    envelope: { findFirstOrThrow: mocks.findEnvelope },
    recipient: { updateMany: vi.fn() },
    $transaction: mocks.transaction,
  },
}));
vi.mock('@documenso/signing', () => ({ signPdf: vi.fn().mockResolvedValue(new Uint8Array([1])) }));
vi.mock('@lingui/core/macro', () => ({ msg: vi.fn(), t: vi.fn() }));
vi.mock('@libpdf/core', () => ({
  PDF: {
    load: vi.fn().mockResolvedValue({
      flattenAll: vi.fn(),
      upgradeVersion: vi.fn(),
      save: vi.fn().mockResolvedValue(new Uint8Array([1])),
    }),
  },
}));
vi.mock('../../../server-only/team/get-team-settings', () => ({
  getTeamSettings: vi.fn().mockResolvedValue({}),
}));
vi.mock('../../../universal/upload/get-file.server', () => ({
  getFileServerSide: vi.fn().mockResolvedValue(new Uint8Array([1])),
}));
vi.mock('../../../universal/upload/put-file.server', () => ({
  putPdfFileServerSide: vi.fn().mockResolvedValue({ documentData: { id: 'unpublished-pdf' } }),
}));
vi.mock('../../../universal/upload/delete-file', () => ({ deleteFile: mocks.deleteFile }));
vi.mock('../../../utils/logger', () => ({ logger: { warn: mocks.warn } }));
vi.mock('../../../server-only/document/send-completed-email', () => ({ sendCompletedEmail: vi.fn() }));
vi.mock('../../../server-only/webhooks/trigger/trigger-webhook', () => ({ triggerWebhook: vi.fn() }));

const io: JobRunIO = {
  runTask: async (_key, action) => await action(),
  triggerJob: vi.fn(),
  wait: vi.fn(),
  logger: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), log: vi.fn(), warn: vi.fn() },
};

const unpublished = {
  type: DocumentDataType.S3_PATH,
  data: 'sealed-copy',
  initialData: 'source-pdf',
};

const runSeal = async () => await run({ payload: { documentId: 42 }, io });

describe('unpublished onboarding PDF after a sealing race', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findEnvelope.mockResolvedValue({
      id: 'envelope_1',
      externalId: `service-core-formal-onboarding-v1-generic-42-${'a'.repeat(64)}`,
      status: DocumentStatus.PENDING,
      internalVersion: 2,
      qrToken: 'qr_fixture',
      documentMeta: {},
      recipients: [{ role: RecipientRole.SIGNER, signingStatus: SigningStatus.SIGNED }],
      fields: [],
      envelopeItems: [
        {
          id: 'item',
          title: 'contract.pdf',
          documentData: { id: 'source-data', data: unpublished.initialData },
          field: [],
        },
      ],
    });
    mocks.publish.mockResolvedValue({ count: 0 });
    mocks.findUnattachedData.mockResolvedValue(unpublished);
    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) =>
      await callback({
        $queryRaw: vi.fn(),
        envelope: { updateMany: mocks.publish },
        envelopeItem: { update: mocks.attachData },
        documentData: { findFirst: mocks.findUnattachedData, delete: mocks.deleteData },
      }),
    );
  });

  it('deletes the losing copy when the database confirmed that no item uses it', async () => {
    await runSeal();

    expect(mocks.attachData).not.toHaveBeenCalled();
    expect(mocks.findUnattachedData).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'unpublished-pdf', envelopeItem: null },
    }));
    expect(mocks.deleteFile).toHaveBeenCalledExactlyOnceWith({
      type: unpublished.type,
      data: unpublished.data,
    });
    expect(mocks.deleteData).toHaveBeenCalledExactlyOnceWith({ where: { id: 'unpublished-pdf' } });
  });

  it('leaves a referenced copy alone', async () => {
    mocks.findUnattachedData.mockResolvedValue(null);

    await runSeal();

    expect(mocks.deleteFile).not.toHaveBeenCalled();
    expect(mocks.deleteData).not.toHaveBeenCalled();
  });

  it('leaves the original object alone even if the discarded row shares its key', async () => {
    mocks.findUnattachedData.mockResolvedValue({ ...unpublished, data: unpublished.initialData });

    await runSeal();

    expect(mocks.deleteFile).not.toHaveBeenCalled();
    expect(mocks.deleteData).toHaveBeenCalledExactlyOnceWith({ where: { id: 'unpublished-pdf' } });
  });

  it('leaves the copy alone when the transaction commit is uncertain', async () => {
    const uncertain = new Error('commit response lost');
    mocks.transaction.mockRejectedValueOnce(uncertain);

    await expect(runSeal()).rejects.toBe(uncertain);

    expect(mocks.findUnattachedData).not.toHaveBeenCalled();
    expect(mocks.deleteFile).not.toHaveBeenCalled();
    expect(mocks.deleteData).not.toHaveBeenCalled();
  });

  it('logs a failed object cleanup and retains its row for diagnosis', async () => {
    mocks.deleteFile.mockRejectedValueOnce(new Error('Storage unavailable'));

    await runSeal();

    expect(mocks.deleteData).not.toHaveBeenCalled();
    expect(mocks.warn).toHaveBeenCalledWith(expect.objectContaining({
      envelopeId: 'envelope_1',
      documentDataId: 'unpublished-pdf',
    }));
  });
});
