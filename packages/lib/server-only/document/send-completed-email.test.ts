import { DocumentSource, RecipientRole } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { JobRunIO } from '../../jobs/client/_internal/job';
import type { Json } from '../../jobs/client/_internal/json';
import { run as sendCompletedEmail } from '../../jobs/definitions/emails/send-document-completed-emails.handler';

const mocks = vi.hoisted(() => ({
  findEnvelope: vi.fn(),
  sendMail: vi.fn(),
  createAuditLog: vi.fn(),
  getFile: vi.fn(),
}));

vi.mock('@documenso/prisma', () => ({
  prisma: {
    envelope: { findUnique: mocks.findEnvelope },
    documentAuditLog: { create: mocks.createAuditLog },
  },
}));
vi.mock('@documenso/email/mailer', () => ({ mailer: { sendMail: mocks.sendMail } }));
vi.mock('@documenso/email/templates/document-completed', () => ({
  DocumentCompletedEmailTemplate: vi.fn(),
}));
vi.mock('@lingui/core/macro', () => ({ msg: vi.fn(), t: vi.fn() }));
vi.mock('../../client-only/providers/i18n-server', () => ({
  getI18nInstance: async () => ({ _: () => 'Signing completed' }),
}));
vi.mock('../../constants/app', () => ({ NEXT_PUBLIC_WEBAPP_URL: () => 'https://example.test' }));
vi.mock('../../universal/upload/get-file.server', () => ({ getFileServerSide: mocks.getFile }));
vi.mock('../../utils/render-email-with-i18n', () => ({ renderEmailWithI18N: vi.fn() }));
vi.mock('../../utils/teams', () => ({ formatDocumentsPath: () => '/documents' }));
vi.mock('../email/get-email-context', () => ({
  getEmailContext: async () => ({ senderEmail: 'sender@example.test', emailTransport: { sendMail: mocks.sendMail } }),
}));

const email = {
  owner: 'owner@example.test',
  applicant: 'applicant@example.test',
  platform: 'platform@example.test',
};

describe('sendCompletedEmail durable recipient deliveries', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getFile.mockResolvedValue(new Uint8Array([1]));
    mocks.findEnvelope.mockResolvedValue({
      id: 'envelope_fixture',
      title: 'Fixture',
      source: DocumentSource.DOCUMENT,
      envelopeItems: [{ title: 'fixture', documentData: { id: 'fixture-pdf' } }],
      documentMeta: {
        emailSettings: { documentCompleted: true, ownerDocumentCompleted: true },
      },
      user: { id: 10, name: 'Owner', email: email.owner },
      team: { id: 54, url: 'test-team' },
      teamId: 54,
      recipients: [
        { id: 20, role: RecipientRole.SIGNER, name: 'Applicant', email: email.applicant },
        { id: 21, role: RecipientRole.SIGNER, name: 'Platform', email: email.platform },
      ],
    });
  });

  it.each(['smtp', 'audit'])(
    'retries a recipient %s failure without resending any completed deliveries',
    async (failureType) => {
      const failure = new Error('Transient delivery error');
      let failed = false;
      mocks.sendMail.mockImplementation(async ({ to }: { to: Array<{ address: string }> }) => {
        if (failureType === 'smtp' && to[0].address === email.platform && !failed) {
          failed = true;
          throw failure;
        }
      });
      mocks.createAuditLog.mockImplementation(
        async ({ data }: { data: { data: { recipientEmail: string } } }) => {
          if (failureType === 'audit' && data.data.recipientEmail === email.platform && !failed) {
            failed = true;
            throw failure;
          }
        },
      );

      const checkpoints = new Map<string, Json | void>();
      const io: JobRunIO = {
        wait: vi.fn(), triggerJob: vi.fn(),
        logger: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), log: vi.fn(), warn: vi.fn() },
        runTask: async <T extends Json | void>(key: string, action: () => Promise<T>) => {
          if (checkpoints.has(key)) {
            return checkpoints.get(key) as T;
          }
          const result = await action();
          checkpoints.set(key, result);
          return result;
        },
      };
      const send = () => sendCompletedEmail({ payload: { envelopeId: 'envelope_fixture' }, io });

      await expect(send()).rejects.toBe(failure);
      expect(checkpoints.has('audit-completed-email-owner-10')).toBe(true);
      expect(checkpoints.has('audit-completed-email-recipient-20')).toBe(true);
      await expect(send()).resolves.toBeUndefined();

      const deliveryCounts = (address: string) =>
        mocks.sendMail.mock.calls.filter(([message]) => message.to[0].address === address).length;
      expect(deliveryCounts(email.owner)).toBe(1);
      expect(deliveryCounts(email.applicant)).toBe(1);
      expect(deliveryCounts(email.platform)).toBe(failureType === 'smtp' ? 2 : 1);
      expect(mocks.getFile).toHaveBeenCalledTimes(failureType === 'smtp' ? 2 : 1);
      expect(checkpoints.has('audit-completed-email-recipient-21')).toBe(true);
    },
  );
});
