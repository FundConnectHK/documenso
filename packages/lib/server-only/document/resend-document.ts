import { createElement } from 'react';

import { msg } from '@lingui/core/macro';
import {
  DocumentSigningOrder,
  DocumentStatus,
  EnvelopeType,
  OrganisationType,
  Prisma,
  RecipientRole,
  SendStatus,
  SigningStatus,
  WebhookTriggerEvents,
} from '@prisma/client';

import { mailer } from '@documenso/email/mailer';
import { DocumentInviteEmailTemplate } from '@documenso/email/templates/document-invite';
import { resolveExpiresAt } from '@documenso/lib/constants/envelope-expiration';
import {
  RECIPIENT_ROLES_DESCRIPTION,
  RECIPIENT_ROLE_TO_EMAIL_TYPE,
  getRecipientActionVerbZhHk,
} from '@documenso/lib/constants/recipient-roles';
import { DOCUMENT_AUDIT_LOG_TYPE } from '@documenso/lib/types/document-audit-logs';
import type { ApiRequestMetadata } from '@documenso/lib/universal/extract-request-metadata';
import { createDocumentAuditLogData } from '@documenso/lib/utils/document-audit-logs';
import { renderCustomEmailTemplate } from '@documenso/lib/utils/render-custom-email-template';
import { prisma } from '@documenso/prisma';

import { getI18nInstance } from '../../client-only/providers/i18n-server';
import { NEXT_PUBLIC_WEBAPP_URL } from '../../constants/app';
import { FORMAL_ONBOARDING_DRAFT_EXTERNAL_ID_PATTERN } from '../../constants/onboarding';
import { AppError, AppErrorCode } from '../../errors/app-error';
import { jobs } from '../../jobs/client';
import { extractDerivedDocumentEmailSettings } from '../../types/document-email';
import {
  ZWebhookDocumentSchema,
  mapEnvelopeToWebhookDocumentPayload,
} from '../../types/webhook-payload';
import { isDocumentCompleted } from '../../utils/document';
import { type EnvelopeIdOptions, mapSecondaryIdToDocumentId } from '../../utils/envelope';
import {
  getFormalOnboardingReminderRecipient,
  isRecipientEmailValidForSending,
} from '../../utils/recipients';
import { renderEmailWithI18N } from '../../utils/render-email-with-i18n';
import { getEmailContext } from '../email/get-email-context';
import { assertSigningMail } from '../email/signing-mail-policy';
import { getEnvelopeWhereInput } from '../envelope/get-envelope-by-id';
import { triggerWebhook } from '../webhooks/trigger/trigger-webhook';
import { assertDocumentSigningAvailable, lockDocumentForSending } from './document-signing-state';

export type ResendDocumentOptions = {
  id: EnvelopeIdOptions;
  userId: number;
  recipients: number[];
  teamId: number;
  requestMetadata: ApiRequestMetadata;
};

export const resendDocument = async ({
  id,
  userId,
  recipients,
  teamId,
  requestMetadata,
}: ResendDocumentOptions) => {
  const user = await prisma.user.findFirstOrThrow({
    where: {
      id: userId,
    },
    select: {
      id: true,
      email: true,
      name: true,
    },
  });

  const { envelopeWhereInput } = await getEnvelopeWhereInput({
    id,
    type: EnvelopeType.DOCUMENT,
    userId,
    teamId,
  });

  const envelope = await prisma.envelope.findUnique({
    where: envelopeWhereInput,
    include: {
      recipients: true,
      documentMeta: true,
      team: {
        select: {
          teamEmail: true,
          name: true,
        },
      },
    },
  });

  if (!envelope) {
    throw new Error('Document not found');
  }

  assertDocumentSigningAvailable(envelope);

  const { strict } = assertSigningMail({ type: 'invitation', teamId: envelope.teamId, userId });

  if (envelope.recipients.length === 0) {
    throw new Error('Document has no recipients');
  }

  if (envelope.status === DocumentStatus.DRAFT) {
    throw new Error('Can not send draft document');
  }

  if (isDocumentCompleted(envelope.status)) {
    throw new Error('Can not send completed document');
  }

  const { recipientsToRemind, queuedInvitation } = await prisma.$transaction(
    async (tx) => {
      const current = await lockDocumentForSending({ tx, envelopeId: envelope.id, teamId });
      const currentMeta = await tx.documentMeta.findUniqueOrThrow({
        where: { id: current.documentMetaId },
      });
      const isFormalOnboarding = FORMAL_ONBOARDING_DRAFT_EXTERNAL_ID_PATTERN.test(
        current.externalId ?? '',
      );
      let remaining = isFormalOnboarding
        ? await getFormalOnboardingReminderRecipients({
            tx,
            envelopeId: current.id,
            signingOrder: currentMeta.signingOrder,
            requestedIds: recipients,
          })
        : await tx.recipient.findMany({
            where: {
              envelopeId: current.id,
              id: { in: recipients },
              signingStatus: SigningStatus.NOT_SIGNED,
              role: { not: RecipientRole.CC },
            },
          });
      const retrySequentialDelivery =
        !isFormalOnboarding &&
        currentMeta.signingOrder === DocumentSigningOrder.SEQUENTIAL &&
        remaining.some((recipient) => recipient.sendStatus === SendStatus.NOT_SENT);

      if (retrySequentialDelivery) {
        const active = await tx.recipient.findFirst({
          where: {
            envelopeId: current.id,
            signingStatus: { not: SigningStatus.SIGNED },
            role: { not: RecipientRole.CC },
          },
          orderBy: [{ signingOrder: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }],
        });
        if (
          !active ||
          active.signingStatus !== SigningStatus.NOT_SIGNED ||
          !recipients.includes(active.id)
        ) {
          throw new AppError(AppErrorCode.INVALID_REQUEST, {
            message: 'Only the current signing recipient can receive a sequential invitation',
          });
        }
        remaining = [active];
      }

      const expiresAt = resolveExpiresAt(currentMeta.envelopeExpirationPeriod ?? null);

      if (expiresAt && remaining.length > 0) {
        await tx.recipient.updateMany({
          where: { id: { in: remaining.map((recipient) => recipient.id) } },
          data: { expiresAt, expirationNotifiedAt: null },
        });
      }

      // An unconfirmed first delivery must share the invitation worker's
      // recipient lock and SendStatus, including when retried from this UI.
      const next = isFormalOnboarding || retrySequentialDelivery ? remaining[0] : undefined;
      const queuedInvitation =
        next?.sendStatus === SendStatus.NOT_SENT &&
        (isFormalOnboarding ||
          extractDerivedDocumentEmailSettings(currentMeta).recipientSigningRequest)
          ? {
              documentId: mapSecondaryIdToDocumentId(current.secondaryId),
              recipientId: next.id,
              ...(isFormalOnboarding && { forceOnboardingInvite: true }),
            }
          : null;

      return { recipientsToRemind: remaining, queuedInvitation };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 15000 },
  );

  if (queuedInvitation) {
    await jobs.triggerJob({
      name: 'send.signing.requested.email',
      payload: {
        userId,
        ...queuedInvitation,
        requestMetadata: requestMetadata.requestMetadata,
      },
    });
    return envelope;
  }

  const isRecipientSigningRequestEmailEnabled = extractDerivedDocumentEmailSettings(
    envelope.documentMeta,
  ).recipientSigningRequest;

  if (!isRecipientSigningRequestEmailEnabled) {
    return envelope;
  }

  const { branding, emailLanguage, organisationType, senderEmail, replyToEmail } =
    await getEmailContext({
      emailType: 'RECIPIENT',
      source: {
        type: 'team',
        teamId: envelope.teamId,
      },
      meta: envelope.documentMeta,
    });

  await Promise.all(
    recipientsToRemind.map(async (recipient) => {
      if (recipient.role === RecipientRole.CC || !isRecipientEmailValidForSending(recipient)) {
        return;
      }

      const i18n = await getI18nInstance(emailLanguage);

      const recipientEmailType = RECIPIENT_ROLE_TO_EMAIL_TYPE[recipient.role];

      const { email, name } = recipient;
      const selfSigner = email === user.email;

      const recipientActionVerb = i18n
        ._(RECIPIENT_ROLES_DESCRIPTION[recipient.role].actionVerb)
        .toLowerCase();

      let emailMessage = envelope.documentMeta.message || '';
      let emailSubject = i18n._(msg`Reminder: Please ${recipientActionVerb} this document`);

      if (selfSigner) {
        const actionVerbZhHk = getRecipientActionVerbZhHk(recipient.role);

        emailMessage = i18n._(msg`您已發起文件「${envelope.title}」，請您${actionVerbZhHk}。`);
        emailSubject = i18n._(msg`提醒：請${actionVerbZhHk}您的文件`);
      }

      if (organisationType === OrganisationType.ORGANISATION) {
        emailSubject = i18n._(
          msg`Reminder: ${envelope.team.name} invited you to ${recipientActionVerb} a document`,
        );
        emailMessage =
          envelope.documentMeta.message ||
          i18n._(
            msg`${user.name || user.email} on behalf of "${envelope.team.name}" has invited you to ${recipientActionVerb} the document "${envelope.title}".`,
          );
      }

      if (strict) {
        emailSubject = i18n._(msg`Reminder: Please ${recipientActionVerb} this document`);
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
            ? envelope.team?.teamEmail?.email || user.email
            : user.email,
        assetBaseUrl,
        signDocumentLink,
        customBody: renderCustomEmailTemplate(emailMessage, customEmailTemplate),
        role: recipient.role,
        selfSigner,
        organisationType,
        teamName: envelope.team?.name,
      });

      const [html, text] = await Promise.all([
        renderEmailWithI18N(template, {
          lang: emailLanguage,
          branding,
        }),
        renderEmailWithI18N(template, {
          lang: emailLanguage,
          branding,
          plainText: true,
        }),
      ]);

      // Send email outside any transaction to avoid holding a connection
      // open during network I/O.
      await mailer.sendMail({
        to: {
          address: email,
          name,
        },
        from: senderEmail,
        replyTo: replyToEmail,
        subject:
          !strict && envelope.documentMeta.subject
            ? renderCustomEmailTemplate(
                i18n._(msg`Reminder: ${envelope.documentMeta.subject}`),
                customEmailTemplate,
              )
            : emailSubject,
        html,
        text,
      });

      await prisma.documentAuditLog.create({
        data: createDocumentAuditLogData({
          type: DOCUMENT_AUDIT_LOG_TYPE.EMAIL_SENT,
          envelopeId: envelope.id,
          metadata: requestMetadata,
          data: {
            emailType: recipientEmailType,
            recipientEmail: recipient.email,
            recipientName: recipient.name,
            recipientRole: recipient.role,
            recipientId: recipient.id,
            isResending: true,
          },
        }),
      });
    }),
  );

  await triggerWebhook({
    event: WebhookTriggerEvents.DOCUMENT_REMINDER_SENT,
    data: ZWebhookDocumentSchema.parse(mapEnvelopeToWebhookDocumentPayload(envelope)),
    userId: envelope.userId,
    teamId: envelope.teamId,
  });

  return envelope;
};

const getFormalOnboardingReminderRecipients = async ({
  tx,
  envelopeId,
  signingOrder,
  requestedIds,
}: {
  tx: Prisma.TransactionClient;
  envelopeId: string;
  signingOrder: DocumentSigningOrder;
  requestedIds: number[];
}) => {
  // Determine the current signer from all recipients under the envelope lock.
  // Looking only at the requested IDs could skip Party B and notify Party A early.
  const signers = await tx.recipient.findMany({
    where: {
      envelopeId,
      role: RecipientRole.SIGNER,
    },
  });
  const next = getFormalOnboardingReminderRecipient(signers);

  if (
    signingOrder !== DocumentSigningOrder.SEQUENTIAL ||
    !next ||
    !requestedIds.includes(next.id)
  ) {
    throw new AppError(AppErrorCode.INVALID_REQUEST, {
      message: 'Only the current signing recipient can receive a formal onboarding reminder',
    });
  }

  return [next];
};
