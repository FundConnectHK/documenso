import { createElement } from 'react';

import { msg } from '@lingui/core/macro';
import { DocumentSource, DocumentStatus, EnvelopeType } from '@prisma/client';

import { mailer } from '@documenso/email/mailer';
import { DocumentCompletedEmailTemplate } from '@documenso/email/templates/document-completed';
import { prisma } from '@documenso/prisma';

import { getI18nInstance } from '../../client-only/providers/i18n-server';
import { NEXT_PUBLIC_WEBAPP_URL } from '../../constants/app';
import type { JobRunIO } from '../../jobs/client/_internal/job';
import { DOCUMENT_AUDIT_LOG_TYPE } from '../../types/document-audit-logs';
import { extractDerivedDocumentEmailSettings } from '../../types/document-email';
import type { RequestMetadata } from '../../universal/extract-request-metadata';
import { getFileServerSide } from '../../universal/upload/get-file.server';
import { createDocumentAuditLogData } from '../../utils/document-audit-logs';
import type { EnvelopeIdOptions } from '../../utils/envelope';
import { unsafeBuildEnvelopeIdQuery } from '../../utils/envelope';
import { getPdfFileName } from '../../utils/pdf-filename';
import { isRecipientEmailValidForSending } from '../../utils/recipients';
import { renderCustomEmailTemplate } from '../../utils/render-custom-email-template';
import { renderEmailWithI18N } from '../../utils/render-email-with-i18n';
import { formatDocumentsPath } from '../../utils/teams';
import { getEmailContext } from '../email/get-email-context';
import { assertSigningMail } from '../email/signing-mail-policy';
import { getRecipientSignedPdfAccessState } from './recipient-signed-pdf-access';

export interface SendDocumentOptions {
  id: EnvelopeIdOptions;
  requestMetadata?: RequestMetadata;
  io: Pick<JobRunIO, 'runTask'>;
}

export const sendCompletedEmail = async ({ id, requestMetadata, io }: SendDocumentOptions) => {
  const envelope = await prisma.envelope.findUnique({
    where: unsafeBuildEnvelopeIdQuery(id, EnvelopeType.DOCUMENT),
    include: {
      envelopeItems: {
        include: {
          documentData: {
            select: {
              type: true,
              id: true,
              data: true,
            },
          },
        },
      },
      documentMeta: true,
      recipients: true,
      user: {
        select: {
          id: true,
          email: true,
          name: true,
        },
      },
      team: {
        select: {
          id: true,
          url: true,
        },
      },
    },
  });

  if (!envelope) {
    throw new Error('Document not found');
  }

  if (
    envelope.status !== DocumentStatus.COMPLETED ||
    envelope.deletedAt ||
    envelope.signingRevokedAt
  ) {
    return;
  }

  const { strict } = assertSigningMail({ type: 'team', teamId: envelope.teamId });
  const isDirectTemplate = !strict && envelope.source === DocumentSource.TEMPLATE_DIRECT_LINK;

  if (envelope.recipients.length === 0) {
    throw new Error('Document has no recipients');
  }

  const { user: owner } = envelope;

  const createDeliveryContext = async () => {
    const [emailContext, attachments] = await Promise.all([
      getEmailContext({
        emailType: 'RECIPIENT',
        source: {
          type: 'team',
          teamId: envelope.teamId,
        },
        meta: envelope.documentMeta,
      }),
      Promise.all(
        envelope.envelopeItems.map(async (envelopeItem) => {
          const file = await getFileServerSide(envelopeItem.documentData);

          // Use the envelope title for version 1, and the item title for version 2.
          const title = envelope.internalVersion === 1 ? envelope.title : envelopeItem.title;

          return {
            filename: getPdfFileName(title, 'attachment'),
            content: Buffer.from(file),
            contentType: 'application/pdf',
          };
        }),
      ),
    ]);

    return { ...emailContext, attachments };
  };
  // Avoid refetching PDFs on a retry that only needs to store an audit entry.
  let deliveryContext: ReturnType<typeof createDeliveryContext> | undefined;
  const loadDeliveryContext = async () => (deliveryContext ??= createDeliveryContext());

  const assetBaseUrl = NEXT_PUBLIC_WEBAPP_URL() || 'http://localhost:3000';

  let documentOwnerDownloadLink = `${NEXT_PUBLIC_WEBAPP_URL()}${formatDocumentsPath(
    envelope.team?.url,
  )}/${envelope.id}`;

  if (envelope.team?.url) {
    documentOwnerDownloadLink = `${NEXT_PUBLIC_WEBAPP_URL()}/t/${envelope.team.url}/documents/${
      envelope.id
    }`;
  }

  const emailSettings = extractDerivedDocumentEmailSettings(envelope.documentMeta);
  const isDocumentCompletedEmailEnabled = emailSettings.documentCompleted;
  const isOwnerDocumentCompletedEmailEnabled = emailSettings.ownerDocumentCompleted;
  const deliveries: Promise<void>[] = [];

  // Send email to document owner if:
  // 1. Owner document completed emails are enabled AND
  // 2. Either:
  //    - The owner is not a recipient, OR
  //    - Recipient emails are disabled
  if (
    isOwnerDocumentCompletedEmailEnabled &&
    (!envelope.recipients.find((recipient) => recipient.email === owner.email) ||
      !isDocumentCompletedEmailEnabled)
  ) {
    const sendOwner = async () => {
      const { branding, emailLanguage, senderEmail, replyToEmail, attachments } =
        await loadDeliveryContext();
      const template = createElement(DocumentCompletedEmailTemplate, {
        documentName: envelope.title,
        assetBaseUrl,
        downloadLink: documentOwnerDownloadLink,
      });

      const [html, text] = await Promise.all([
        renderEmailWithI18N(template, { lang: emailLanguage, branding }),
        renderEmailWithI18N(template, {
          lang: emailLanguage,
          branding,
          plainText: true,
        }),
      ]);

      const i18n = await getI18nInstance(emailLanguage);

      await mailer.sendMail({
        to: [
          {
            name: owner.name || '',
            address: owner.email,
          },
        ],
        from: senderEmail,
        replyTo: replyToEmail,
        subject: i18n._(msg`Signing Complete!`),
        html,
        text,
        attachments,
      });
    };
    const auditOwner = async () => {
      await prisma.documentAuditLog.create({
        data: createDocumentAuditLogData({
          type: DOCUMENT_AUDIT_LOG_TYPE.EMAIL_SENT,
          envelopeId: envelope.id,
          user: null,
          requestMetadata,
          data: {
            emailType: 'DOCUMENT_COMPLETED',
            recipientEmail: owner.email,
            recipientName: owner.name ?? '',
            recipientId: owner.id,
            recipientRole: 'OWNER',
            isResending: false,
          },
        }),
      });
    };
    deliveries.push(deliverCompletionEmail(io, `owner-${owner.id}`, sendOwner, auditOwner));
  }

  const recipientsToNotify = isDocumentCompletedEmailEnabled
    ? envelope.recipients.filter(
        (recipient) => !recipient.documentDeletedAt && isRecipientEmailValidForSending(recipient),
      )
    : [];

  for (const recipient of recipientsToNotify) {
    const sendRecipient = async () => {
      const { branding, emailLanguage, senderEmail, replyToEmail, attachments } =
        await loadDeliveryContext();
      const customEmailTemplate = {
        'signer.name': recipient.name,
        'signer.email': recipient.email,
        'document.name': envelope.title,
      };

      const downloadLink =
        getRecipientSignedPdfAccessState(envelope, recipient) === 'downloadable'
          ? `${NEXT_PUBLIC_WEBAPP_URL()}/sign/${recipient.token}/complete`
          : null;

      const template = createElement(DocumentCompletedEmailTemplate, {
        documentName: envelope.title,
        assetBaseUrl,
        downloadLink: recipient.email === owner.email ? documentOwnerDownloadLink : downloadLink,
        customBody:
          isDirectTemplate && envelope.documentMeta?.message
            ? renderCustomEmailTemplate(envelope.documentMeta.message, customEmailTemplate)
            : undefined,
      });

      const [html, text] = await Promise.all([
        renderEmailWithI18N(template, { lang: emailLanguage, branding }),
        renderEmailWithI18N(template, {
          lang: emailLanguage,
          branding,
          plainText: true,
        }),
      ]);

      const i18n = await getI18nInstance(emailLanguage);

      await mailer.sendMail({
        to: [
          {
            name: recipient.name,
            address: recipient.email,
          },
        ],
        from: senderEmail,
        replyTo: replyToEmail,
        subject:
          isDirectTemplate && envelope.documentMeta?.subject
            ? renderCustomEmailTemplate(envelope.documentMeta.subject, customEmailTemplate)
            : i18n._(msg`Signing Complete!`),
        html,
        text,
        attachments,
      });
    };
    const auditRecipient = async () => {
      await prisma.documentAuditLog.create({
        data: createDocumentAuditLogData({
          type: DOCUMENT_AUDIT_LOG_TYPE.EMAIL_SENT,
          envelopeId: envelope.id,
          user: null,
          requestMetadata,
          data: {
            emailType: 'DOCUMENT_COMPLETED',
            recipientEmail: recipient.email,
            recipientName: recipient.name,
            recipientId: recipient.id,
            recipientRole: recipient.role,
            isResending: false,
          },
        }),
      });
    };
    deliveries.push(
      deliverCompletionEmail(io, `recipient-${recipient.id}`, sendRecipient, auditRecipient),
    );
  }

  const results = await Promise.allSettled(deliveries);
  const failure = results.find((result) => result.status === 'rejected');
  if (failure) {
    throw failure.reason;
  }
};

const deliverCompletionEmail = async (
  io: Pick<JobRunIO, 'runTask'>,
  recipientKey: string,
  send: () => Promise<void>,
  audit: () => Promise<void>,
) => {
  // A failed delivery or audit should not re-send the other finished emails.
  // A crash after SMTP accepts a message but before this checkpoint is persisted
  // can still repeat the send.
  await io.runTask(`send-completed-email-${recipientKey}`, send);
  await io.runTask(`audit-completed-email-${recipientKey}`, audit);
};
