import { createElement } from 'react';

import { msg } from '@lingui/core/macro';
import {
  DocumentSigningOrder,
  DocumentSource,
  DocumentStatus,
  EnvelopeType,
  OrganisationType,
  RecipientRole,
  SendStatus,
  SigningStatus,
} from '@prisma/client';

import { mailer } from '@documenso/email/mailer';
import DocumentInviteEmailTemplate from '@documenso/email/templates/document-invite';
import {
  FORMAL_ONBOARDING_DRAFT_EXTERNAL_ID_PATTERN,
  ONBOARDING_DRAFT_EXTERNAL_ID_PATTERN,
  ONBOARDING_INTENT_DRAFT_EXTERNAL_ID_PATTERN,
} from '@documenso/lib/constants/onboarding';
import { isRecipientEmailValidForSending } from '@documenso/lib/utils/recipients';
import { prisma } from '@documenso/prisma';

import { getI18nInstance } from '../../../client-only/providers/i18n-server';
import { NEXT_PUBLIC_WEBAPP_URL } from '../../../constants/app';
import {
  RECIPIENT_ROLES_DESCRIPTION,
  RECIPIENT_ROLE_TO_EMAIL_TYPE,
  getRecipientActionVerbZhHk,
} from '../../../constants/recipient-roles';
import { getEmailContext } from '../../../server-only/email/get-email-context';
import { assertSigningMail } from '../../../server-only/email/signing-mail-policy';
import { DOCUMENT_AUDIT_LOG_TYPE } from '../../../types/document-audit-logs';
import { extractDerivedDocumentEmailSettings } from '../../../types/document-email';
import { createDocumentAuditLogData } from '../../../utils/document-audit-logs';
import { unsafeBuildEnvelopeIdQuery } from '../../../utils/envelope';
import { renderCustomEmailTemplate } from '../../../utils/render-custom-email-template';
import { renderEmailWithI18N } from '../../../utils/render-email-with-i18n';
import type { JobRunIO } from '../../client/_internal/job';
import type { TSendSigningEmailJobDefinition } from './send-signing-email';

export const run = async ({
  payload,
  io,
}: {
  payload: TSendSigningEmailJobDefinition;
  io: JobRunIO;
}) => {
  const { userId, documentId, recipientId, requestMetadata } = payload;

  const [user, envelope, recipient] = await Promise.all([
    prisma.user.findFirstOrThrow({
      where: {
        id: userId,
      },
      select: {
        id: true,
        email: true,
        name: true,
      },
    }),
    prisma.envelope.findFirstOrThrow({
      where: {
        ...unsafeBuildEnvelopeIdQuery(
          {
            type: 'documentId',
            id: documentId,
          },
          EnvelopeType.DOCUMENT,
        ),
        status: DocumentStatus.PENDING,
      },
      include: {
        documentMeta: true,
        team: {
          select: {
            teamEmail: true,
            name: true,
          },
        },
      },
    }),
    prisma.recipient.findFirstOrThrow({
      where: {
        id: recipientId,
      },
    }),
  ]);

  const { documentMeta, team } = envelope;

  if (
    recipient.role === RecipientRole.CC ||
    recipient.envelopeId !== envelope.id ||
    recipient.documentDeletedAt ||
    ONBOARDING_INTENT_DRAFT_EXTERNAL_ID_PATTERN.test(envelope.externalId ?? '') ||
    envelope.signingRevokedAt ||
    envelope.deletedAt ||
    recipient.signingStatus === SigningStatus.SIGNED ||
    recipient.signingStatus === SigningStatus.REJECTED
  ) {
    return;
  }

  const isRecipientSigningRequestEmailEnabled = extractDerivedDocumentEmailSettings(
    envelope.documentMeta,
  ).recipientSigningRequest;

  const isOnboardingDocument = ONBOARDING_DRAFT_EXTERNAL_ID_PATTERN.test(envelope.externalId ?? '');
  const isOnboardingInvitation = payload.forceOnboardingInvite === true && isOnboardingDocument;
  const isFormalOnboarding = FORMAL_ONBOARDING_DRAFT_EXTERNAL_ID_PATTERN.test(
    envelope.externalId ?? '',
  );
  if (isOnboardingInvitation && recipient.sendStatus === SendStatus.SENT) {
    return;
  }
  if (!isRecipientSigningRequestEmailEnabled && !isOnboardingInvitation) {
    return;
  }
  if (!isRecipientEmailValidForSending(recipient)) {
    return;
  }

  const { strict } = assertSigningMail({ type: 'invitation', teamId: envelope.teamId, userId });

  const { branding, emailLanguage, settings, organisationType, senderEmail, replyToEmail } =
    await getEmailContext({
      emailType: 'RECIPIENT',
      source: {
        type: 'team',
        teamId: envelope.teamId,
      },
      meta: envelope.documentMeta,
    });

  const customEmail = envelope?.documentMeta;
  const isDirectTemplate = envelope.source === DocumentSource.TEMPLATE_DIRECT_LINK;

  const recipientEmailType = RECIPIENT_ROLE_TO_EMAIL_TYPE[recipient.role];

  const { email, name } = recipient;
  const selfSigner = email === user.email;

  const i18n = await getI18nInstance(emailLanguage);

  const recipientActionVerb = i18n
    ._(RECIPIENT_ROLES_DESCRIPTION[recipient.role].actionVerb)
    .toLowerCase();

  let emailMessage = customEmail?.message || '';
  let emailSubject = i18n._(msg`Please ${recipientActionVerb} this document`);

  if (selfSigner) {
    const actionVerbZhHk = getRecipientActionVerbZhHk(recipient.role);

    emailMessage = i18n._(msg`您已發起文件「${envelope.title}」，請您${actionVerbZhHk}。`);
    emailSubject = i18n._(msg`請${actionVerbZhHk}您的文件`);
  }

  if (isDirectTemplate) {
    emailMessage = i18n._(
      msg`A document was created by your direct template that requires you to ${recipientActionVerb} it.`,
    );
    emailSubject = i18n._(
      msg`Please ${recipientActionVerb} this document created by your direct template`,
    );
  }

  if (organisationType === OrganisationType.ORGANISATION) {
    emailSubject = i18n._(msg`${team.name} invited you to ${recipientActionVerb} a document`);
    emailMessage = customEmail?.message ?? '';

    if (!emailMessage) {
      const inviterName = user.name || '';

      emailMessage = i18n._(
        settings.includeSenderDetails
          ? msg`${inviterName} on behalf of "${team.name}" has invited you to ${recipientActionVerb} the document "${envelope.title}".`
          : msg`${team.name} has invited you to ${recipientActionVerb} the document "${envelope.title}".`,
      );
    }
  }

  if (strict) {
    emailSubject = i18n._(msg`Please ${recipientActionVerb} this document`);
    emailMessage = '';
  }

  const customEmailTemplate = {
    'signer.name': name,
    'signer.email': email,
    'document.name': envelope.title,
  };

  const assetBaseUrl = NEXT_PUBLIC_WEBAPP_URL() || 'http://localhost:3000';
  const signDocumentLink = `${NEXT_PUBLIC_WEBAPP_URL()}/sign/${recipient.token}`;

  const template = createElement(DocumentInviteEmailTemplate, {
    documentName: envelope.title,
    inviterName: user.name || undefined,
    inviterEmail:
      organisationType === OrganisationType.ORGANISATION
        ? team?.teamEmail?.email || user.email
        : user.email,
    assetBaseUrl,
    signDocumentLink,
    customBody: renderCustomEmailTemplate(emailMessage, customEmailTemplate),
    role: recipient.role,
    selfSigner,
    organisationType,
    teamName: team?.name,
    teamEmail: team?.teamEmail?.email,
    includeSenderDetails: settings.includeSenderDetails,
  });

  const sendSigningEmail = async () => {
    const [html, text] = await Promise.all([
      renderEmailWithI18N(template, { lang: emailLanguage, branding }),
      renderEmailWithI18N(template, {
        lang: emailLanguage,
        branding,
        plainText: true,
      }),
    ]);

    await mailer.sendMail({
      to: {
        name: recipient.name,
        address: recipient.email,
      },
      from: senderEmail,
      replyTo: replyToEmail,
      subject: strict
        ? emailSubject
        : renderCustomEmailTemplate(documentMeta?.subject || emailSubject, customEmailTemplate),
      html,
      text,
    });
  };

  const auditLog = createDocumentAuditLogData({
    type: DOCUMENT_AUDIT_LOG_TYPE.EMAIL_SENT,
    envelopeId: envelope.id,
    user,
    requestMetadata,
    data: {
      emailType: recipientEmailType,
      recipientId: recipient.id,
      recipientName: recipient.name,
      recipientEmail: recipient.email,
      recipientRole: recipient.role,
      isResending: false,
    },
  });

  if (isFormalOnboarding || documentMeta?.signingOrder === DocumentSigningOrder.SEQUENTIAL) {
    const task = isFormalOnboarding
      ? 'deliver-formal-onboarding-invitation'
      : 'deliver-sequential-invitation';
    const delivered = await io.runTask(task, async () => {
      return await prisma.$transaction(
        async (tx) => {
          // The completion handler and a distribution retry can enqueue together.
          // Serialize delivery for this recipient, then re-read the signing order.
          await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(742811175, ${recipient.id}::int)`;

          const current = await tx.envelope.findUnique({
            where: { id: envelope.id },
            include: {
              documentMeta: true,
              recipients: { orderBy: [{ signingOrder: 'asc' }, { id: 'asc' }] },
            },
          });
          const next = current?.recipients.find(
            (signer) =>
              (isFormalOnboarding || signer.role !== RecipientRole.CC) &&
              signer.signingStatus !== SigningStatus.SIGNED,
          );
          if (
            !current ||
            current.externalId !== envelope.externalId ||
            current.teamId !== envelope.teamId ||
            current.deletedAt ||
            current.signingRevokedAt ||
            current.status !== DocumentStatus.PENDING ||
            current.documentMeta?.signingOrder !== DocumentSigningOrder.SEQUENTIAL ||
            next?.id !== recipient.id ||
            (isFormalOnboarding && next.role !== RecipientRole.SIGNER) ||
            next.role !== recipient.role ||
            (!isOnboardingInvitation &&
              !extractDerivedDocumentEmailSettings(current.documentMeta).recipientSigningRequest) ||
            next.signingStatus !== SigningStatus.NOT_SIGNED ||
            next.sendStatus === SendStatus.SENT ||
            next.documentDeletedAt ||
            (next.expiresAt && next.expiresAt <= new Date()) ||
            next.email !== recipient.email ||
            next.token !== recipient.token ||
            !isRecipientEmailValidForSending(next)
          ) {
            return false;
          }

          await sendSigningEmail();
          await tx.recipient.update({
            where: { id: recipient.id },
            data: { sendStatus: SendStatus.SENT },
          });
          return true;
        },
        { timeout: 30_000 },
      );
    });

    if (delivered) {
      await io.runTask('store-audit-log', async () => {
        await prisma.documentAuditLog.create({ data: auditLog });
      });
    }
    return;
  }

  await io.runTask('send-signing-email', sendSigningEmail);

  await io.runTask('update-recipient', async () => {
    await prisma.recipient.update({
      where: {
        id: recipient.id,
      },
      data: {
        sendStatus: SendStatus.SENT,
      },
    });
  });

  await io.runTask('store-audit-log', async () => {
    await prisma.documentAuditLog.create({ data: auditLog });
  });
};
