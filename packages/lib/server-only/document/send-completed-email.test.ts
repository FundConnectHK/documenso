import React from 'react';

import { PDFDocument } from '@cantoo/pdf-lib';
import { DocumentSource, RecipientRole } from '@prisma/client';
import { createTransport } from 'nodemailer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { JobRunIO } from '../../jobs/client/_internal/job';
import type { Json } from '../../jobs/client/_internal/json';
import { sendCompletedEmail } from './send-completed-email';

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
vi.mock('@lingui/react/macro', async () => ({
  Trans: (await import('react')).Fragment,
}));
vi.mock('@lingui/react', () => ({ useLingui: () => ({ _: () => 'Completed Document' }) }));
vi.mock('@lingui/core/macro', () => ({ msg: vi.fn(), t: vi.fn() }));
vi.mock('../../client-only/providers/i18n-server', () => ({
  getI18nInstance: () => ({ _: () => 'Signing completed' }),
}));
vi.mock('../../constants/app', () => ({ NEXT_PUBLIC_WEBAPP_URL: () => 'https://example.test' }));
vi.mock('../../universal/upload/get-file.server', () => ({ getFileServerSide: mocks.getFile }));
vi.mock('../../utils/render-email-with-i18n', async () => ({
  renderEmailWithI18N: (await import('@documenso/email/render')).render,
}));
vi.mock('../../utils/teams', () => ({ formatDocumentsPath: () => '/documents' }));
vi.mock('../email/get-email-context', () => ({
  getEmailContext: () => ({ senderEmail: 'sender@example.test' }),
}));

const email = {
  owner: 'owner@example.test',
  applicant: 'applicant@example.test',
  platform: 'platform@example.test',
};

describe('sendCompletedEmail durable recipient deliveries', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('NEXT_PRIVATE_SIGNING_MAIL_SENDERS', '{"54":[10]}');
    vi.stubEnv('NEXT_PRIVATE_SIGNING_MAIL_MODE', 'strict');
    vi.stubGlobal('React', React);
    mocks.getFile.mockResolvedValue(new Uint8Array([1]));
    mocks.findEnvelope.mockResolvedValue({
      id: 'envelope_fixture',
      type: 'DOCUMENT',
      internalVersion: 2,
      title: 'Fixture',
      status: 'COMPLETED',
      source: DocumentSource.DOCUMENT,
      envelopeItems: [{ title: 'fixture', documentData: { id: 'fixture-pdf' } }],
      documentMeta: {
        emailSettings: { documentCompleted: true, ownerDocumentCompleted: true },
      },
      user: { id: 10, name: 'Owner', email: email.owner },
      team: { id: 54, url: 'test-team' },
      teamId: 54,
      recipients: [
        {
          id: 20,
          token: 'applicant-link',
          role: RecipientRole.SIGNER,
          name: 'Applicant',
          email: email.applicant,
        },
        {
          id: 21,
          token: 'platform-link',
          role: RecipientRole.SIGNER,
          name: 'Platform',
          email: email.platform,
        },
      ],
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  const sendOnce = async () =>
    sendCompletedEmail({
      id: { type: 'envelopeId', id: 'envelope_fixture' },
      io: { runTask: async (_name, action) => await action() },
    });

  it('attaches the sealed PDF separately for the client and platform including email-only access', async () => {
    const doc = await mocks.findEnvelope();
    const pdfFile = await PDFDocument.create();
    pdfFile.addPage().drawText('Local signed-contract fixture');
    const pdf = Buffer.from(await pdfFile.save());
    mocks.getFile.mockResolvedValue(pdf);
    mocks.findEnvelope.mockResolvedValue({
      ...doc,
      documentMeta: {
        distributionMethod: 'EMAIL',
        emailSettings: { documentCompleted: true, ownerDocumentCompleted: false },
      },
      recipients: [
        { ...doc.recipients[0], authOptions: { accessAuth: ['TWO_FACTOR_AUTH'] } },
        doc.recipients[1],
        {
          ...doc.recipients[0],
          id: 22,
          email: 'removed@example.test',
          documentDeletedAt: new Date(),
        },
      ],
    });
    await sendOnce();
    expect(mocks.sendMail).toHaveBeenCalledTimes(2);
    // Stream transport composes real MIME bytes in memory without SMTP or network access.
    const transport = createTransport({ streamTransport: true, buffer: true });
    for (const [mail] of mocks.sendMail.mock.calls) {
      for (const body of [mail.html, mail.text]) {
        if (mail.to[0].address === email.applicant) {
          expect(body).toContain('PDF 附件');
          expect(body).toContain('Open the PDF attached to this email');
          expect(body).not.toContain('/sign/');
          expect(body).not.toContain('下載');
        } else {
          expect(body).toContain('https://example.test/sign/platform-link/complete');
          expect(body).not.toContain('PDF 附件');
        }
      }
      const result = await transport.sendMail(mail);
      expect(result.envelope.to).toEqual([mail.to[0].address]);
      const mime = result.message.toString();
      expect(mime).toContain('Content-Type: application/pdf');
      expect(mime).toContain('Content-Disposition: attachment; filename=fixture.pdf');
      expect(mime.replace(/\s/g, '')).toContain(pdf.toString('base64'));
    }
    for (const address of [email.applicant, email.platform]) {
      expect(mocks.sendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          to: [expect.objectContaining({ address })],
          attachments: [{ filename: 'fixture.pdf', content: pdf, contentType: 'application/pdf' }],
        }),
      );
    }
  });

  it.each([true, false])(
    'keeps the owner workspace link with document verification (owner also signs: %s)',
    async (ownerSigns) => {
      const doc = await mocks.findEnvelope();
      mocks.findEnvelope.mockResolvedValue({
        ...doc,
        authOptions: { globalAccessAuth: ['TWO_FACTOR_AUTH'] },
        recipients: [
          doc.recipients[0],
          ...(ownerSigns ? [{ ...doc.recipients[1], email: email.owner }] : []),
        ],
      });
      await sendOnce();
      expect(mocks.sendMail).toHaveBeenCalledTimes(2);
      const ownerLink = 'https://example.test/t/test-team/documents/envelope_fixture';
      for (const [mail] of mocks.sendMail.mock.calls) {
        for (const body of [mail.html, mail.text]) {
          expect(body).not.toContain('/sign/');
          if (mail.to[0].address === email.owner) {
            expect(body).toContain(ownerLink);
          } else {
            expect(body).not.toContain(ownerLink);
            expect(body).toContain('PDF 附件');
          }
        }
      }
    },
  );

  it.each([
    [1, 'agreement.PDF', 'item', 'agreement.pdf'],
    [1, 'agreement', 'item', 'agreement.pdf'],
    [2, 'agreement', 'item.pdf', 'item.pdf'],
    [2, 'agreement', 'item.pDf.PDF  ', 'item.pdf'],
    [2, 'agreement', 'terms.pdf.v2', 'terms.pdf.v2.pdf'],
  ])(
    'uses a single PDF extension for version %i (%s, %s)',
    async (internalVersion, title, item, filename) => {
      const doc = await mocks.findEnvelope();
      mocks.findEnvelope.mockResolvedValue({
        ...doc,
        internalVersion,
        title,
        envelopeItems: [{ ...doc.envelopeItems[0], title: item }],
      });
      await sendOnce();
      expect(mocks.sendMail).toHaveBeenCalledTimes(3);
      for (const [mail] of mocks.sendMail.mock.calls) {
        expect(mail.attachments).toEqual([expect.objectContaining({ filename })]);
      }
    },
  );

  it.each([
    { status: 'REJECTED' },
    { status: 'PENDING' },
    { deletedAt: new Date() },
    { signingRevokedAt: new Date() },
    {
      documentMeta: {
        distributionMethod: 'NONE',
        emailSettings: { ownerDocumentCompleted: false },
      },
    },
  ])('does not send a completion copy for %o', async (changes) => {
    mocks.findEnvelope.mockResolvedValue({ ...(await mocks.findEnvelope()), ...changes });
    await sendOnce();
    expect(mocks.sendMail).not.toHaveBeenCalled();
    expect(mocks.getFile).not.toHaveBeenCalled();
  });

  it('blocks an unapproved team before reading any PDF', async () => {
    vi.stubEnv('NEXT_PRIVATE_SIGNING_MAIL_SENDERS', '{"99":[10]}');
    vi.stubEnv('NEXT_PRIVATE_SIGNING_MAIL_MODE', 'strict');
    await expect(sendOnce()).rejects.toMatchObject({ statusCode: 403 });
    expect(mocks.sendMail).not.toHaveBeenCalled();
    expect(mocks.getFile).not.toHaveBeenCalled();
  });

  it.each(['smtp', 'audit'])(
    'retries a recipient %s failure without resending any completed deliveries',
    async (failureType) => {
      const failure = new Error('Transient delivery error');
      let failed = false;
      mocks.sendMail.mockImplementation(({ to }: { to: Array<{ address: string }> }) => {
        if (failureType === 'smtp' && to[0].address === email.platform && !failed) {
          failed = true;
          throw failure;
        }
      });
      mocks.createAuditLog.mockImplementation(
        ({ data }: { data: { data: { recipientEmail: string } } }) => {
          if (failureType === 'audit' && data.data.recipientEmail === email.platform && !failed) {
            failed = true;
            throw failure;
          }
        },
      );

      const checkpoints = new Map<string, Json | void>();
      const io: Pick<JobRunIO, 'runTask'> = {
        runTask: vi
          .fn()
          .mockImplementation(async (key: string, action: () => Promise<Json | void>) => {
            if (checkpoints.has(key)) {
              return checkpoints.get(key);
            }
            const result = await action();
            checkpoints.set(key, result);
            return result;
          }),
      };
      const send = async () =>
        sendCompletedEmail({ id: { type: 'envelopeId', id: 'envelope_fixture' }, io });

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
