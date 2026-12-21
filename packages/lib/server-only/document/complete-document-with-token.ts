import {
  DocumentSigningOrder,
  DocumentStatus,
  EnvelopeType,
  type Field,
  FieldType,
  RecipientRole,
  SendStatus,
  SigningStatus,
  WebhookTriggerEvents,
} from '@prisma/client';
import { DateTime } from 'luxon';

import { DEFAULT_DOCUMENT_DATE_FORMAT } from '@documenso/lib/constants/date-formats';
import {
  FORMAL_ONBOARDING_DRAFT_EXTERNAL_ID_PATTERN,
  PERSONAL_ONBOARDING_EFFECTIVE_DATE_LABEL,
} from '@documenso/lib/constants/onboarding';
import { DEFAULT_DOCUMENT_TIME_ZONE } from '@documenso/lib/constants/time-zones';
import {
  DOCUMENT_AUDIT_LOG_TYPE,
  RECIPIENT_DIFF_TYPE,
} from '@documenso/lib/types/document-audit-logs';
import { ZTextFieldMeta } from '@documenso/lib/types/field-meta';
import type { RequestMetadata } from '@documenso/lib/universal/extract-request-metadata';
import {
  fieldsContainUnsignedRequiredField,
  isFieldUnsignedAndRequired,
} from '@documenso/lib/utils/advanced-fields-helpers';
import { createDocumentAuditLogData } from '@documenso/lib/utils/document-audit-logs';
import { prisma } from '@documenso/prisma';

import { AppError, AppErrorCode } from '../../errors/app-error';
import { jobs } from '../../jobs/client';
import type { TRecipientAccessAuth } from '../../types/document-auth';
import { DocumentAuth } from '../../types/document-auth';
import { extractDerivedDocumentEmailSettings } from '../../types/document-email';
import {
  ZWebhookDocumentSchema,
  mapEnvelopeToWebhookDocumentPayload,
} from '../../types/webhook-payload';
import { extractDocumentAuthMethods } from '../../utils/document-auth';
import type { EnvelopeIdOptions } from '../../utils/envelope';
import { mapSecondaryIdToDocumentId, unsafeBuildEnvelopeIdQuery } from '../../utils/envelope';
import { logger } from '../../utils/logger';
import { assertRecipientNotExpired } from '../../utils/recipients';
import { getIsRecipientsTurnToSign } from '../recipient/get-is-recipient-turn';
import { triggerWebhook } from '../webhooks/trigger/trigger-webhook';
import { isRecipientAuthorized } from './is-recipient-authorized';
import { assertSigningEnabled } from './onboarding-intent-signing';
import { sendPendingEmail } from './send-pending-email';
import { withLockedSigningSession } from './with-locked-signing-session';

const assertRequiredSigningFields = (fields: Field[], recipientId: number) => {
  if (!fieldsContainUnsignedRequiredField(fields)) {
    return;
  }

  const unsignedFieldLabels = fields
    .filter(isFieldUnsignedAndRequired)
    .map((field) => field.customText || field.type)
    .filter(Boolean);

  throw new AppError(AppErrorCode.UNSIGNED_FIELDS, {
    message: `Recipient ${recipientId} has unsigned fields`,
    userMessage: unsignedFieldLabels.length > 0 ? unsignedFieldLabels.join(', ') : undefined,
    statusCode: 400,
  });
};

export type CompleteDocumentWithTokenOptions = {
  token: string;
  id: EnvelopeIdOptions;
  userId?: number;
  accessAuthOptions?: TRecipientAccessAuth;
  requestMetadata?: RequestMetadata;
  nextSigner?: {
    email: string;
    name: string;
  };
  /**
   * Override the recipient information. This will only work if the recipient
   * does not have a name or email set.
   */
  recipientOverride?: {
    email?: string;
    name?: string;
  };
};

export const completeDocumentWithToken = async ({
  token,
  id,
  userId,
  accessAuthOptions,
  requestMetadata,
  nextSigner,
  recipientOverride,
}: CompleteDocumentWithTokenOptions) => {
  const envelope = await prisma.envelope.findFirstOrThrow({
    where: {
      ...unsafeBuildEnvelopeIdQuery(id, EnvelopeType.DOCUMENT),
      recipients: {
        some: {
          token,
        },
      },
    },
    include: {
      documentMeta: true,
      recipients: {
        where: {
          token,
        },
      },
    },
  });

  assertSigningEnabled(envelope.externalId);

  const legacyDocumentId = mapSecondaryIdToDocumentId(envelope.secondaryId);

  if (envelope.status !== DocumentStatus.PENDING) {
    throw new Error(`Document ${envelope.id} must be pending`);
  }

  if (envelope.recipients.length === 0) {
    throw new Error(`Document ${envelope.id} has no matching recipient`);
  }

  const [recipient] = envelope.recipients;
  const externalId = envelope.externalId ?? '';
  const formalKind = FORMAL_ONBOARDING_DRAFT_EXTERNAL_ID_PATTERN.exec(externalId)?.[1];
  const isFormalOnboarding = formalKind !== undefined;

  assertRecipientNotExpired(recipient);

  if (recipient.signingStatus === SigningStatus.SIGNED) {
    throw new Error(`Recipient ${recipient.id} has already signed`);
  }

  if (recipient.signingStatus === SigningStatus.REJECTED) {
    throw new AppError(AppErrorCode.UNKNOWN_ERROR, {
      message: 'Recipient has already rejected the document',
      statusCode: 400,
    });
  }

  if (envelope.documentMeta?.signingOrder === DocumentSigningOrder.SEQUENTIAL) {
    const isRecipientsTurn = await getIsRecipientsTurnToSign({
      token: recipient.token,
    });

    if (!isRecipientsTurn) {
      throw new Error(
        `Recipient ${recipient.id} attempted to complete the document before it was their turn`,
      );
    }
  }

  const signingFieldScope = { envelopeId: envelope.id, recipientId: recipient.id };
  const fields = await prisma.field.findMany({ where: signingFieldScope });
  assertRequiredSigningFields(fields, recipient.id);

  let recipientName = recipient.name;
  let recipientEmail = recipient.email;

  // Only trim the name if it's been derived.
  if (!recipientName) {
    recipientName = (
      recipientOverride?.name ||
      fields.find((field) => field.type === FieldType.NAME)?.customText ||
      ''
    ).trim();
  }

  // Only trim the email if it's been derived.
  if (!recipient.email) {
    recipientEmail = (
      recipientOverride?.email ||
      fields.find((field) => field.type === FieldType.EMAIL)?.customText ||
      ''
    )
      .trim()
      .toLowerCase();
  }

  if (!recipientEmail) {
    throw new AppError(AppErrorCode.INVALID_BODY, {
      message: 'Recipient email is required',
    });
  }

  // Check ACCESS AUTH 2FA validation during document completion
  const { derivedRecipientAccessAuth } = extractDocumentAuthMethods({
    documentAuth: envelope.authOptions,
    recipientAuth: recipient.authOptions,
  });

  if (derivedRecipientAccessAuth.includes(DocumentAuth.TWO_FACTOR_AUTH)) {
    if (!accessAuthOptions) {
      throw new AppError(AppErrorCode.UNAUTHORIZED, {
        message: 'Access authentication required',
      });
    }

    if (!recipient.email.trim()) {
      throw new AppError(AppErrorCode.INVALID_REQUEST, {
        message: `Recipient ${recipient.id} requires an email because they have auth requirements.`,
      });
    }

    const isValid = await isRecipientAuthorized({
      type: 'ACCESS_2FA',
      documentAuthOptions: envelope.authOptions,
      recipient: recipient,
      userId, // Can be undefined for non-account recipients
      authOptions: accessAuthOptions,
    });

    if (!isValid) {
      await prisma.documentAuditLog.create({
        data: createDocumentAuditLogData({
          type: DOCUMENT_AUDIT_LOG_TYPE.DOCUMENT_ACCESS_AUTH_2FA_FAILED,
          envelopeId: envelope.id,
          data: {
            recipientId: recipient.id,
            recipientName: recipient.name,
            recipientEmail: recipient.email,
          },
        }),
      });

      throw new AppError(AppErrorCode.TWO_FACTOR_AUTH_FAILED, {
        message: 'Invalid 2FA authentication',
      });
    }

    await prisma.documentAuditLog.create({
      data: createDocumentAuditLogData({
        type: DOCUMENT_AUDIT_LOG_TYPE.DOCUMENT_ACCESS_AUTH_2FA_VALIDATED,
        envelopeId: envelope.id,
        data: {
          recipientId: recipient.id,
          recipientName: recipient.name,
          recipientEmail: recipient.email,
        },
      }),
    });
  }

  const sequential = envelope.documentMeta?.signingOrder === DocumentSigningOrder.SEQUENTIAL;
  const pendingRecipient = await withLockedSigningSession(
    { envelopeId: envelope.id, recipientId: recipient.id, token },
    async (tx, current) => {
      if (current.recipient.email !== recipient.email) {
        throw new AppError(AppErrorCode.INVALID_REQUEST, {
          message: 'The signing recipient has changed',
        });
      }

      const lockedFields = await tx.field.findMany({ where: signingFieldScope });
      const signedAt = new Date();

      assertRequiredSigningFields(lockedFields, recipient.id);

      const isLegacyPersonal = externalId.startsWith('service-core-tianlong-individual-');
      const setApplicantDate =
        isLegacyPersonal || (formalKind === 'personal' && current.recipient.signingOrder === 1);
      // The agreement takes effect on the date of its last signature. The existing
      // effective-date field belongs to the applicant's fields in the template.
      const isFinalPersonalSignature =
        formalKind === 'personal' && current.recipient.signingOrder === 2;
      const setReadOnlyDate = isLegacyPersonal || isFinalPersonalSignature;

      if (recipient.role === RecipientRole.SIGNER && (setReadOnlyDate || setApplicantDate)) {
        const readOnlyDateCandidates = isFinalPersonalSignature
          ? await tx.field.findMany({
              where: {
                envelopeId: envelope.id,
                type: FieldType.TEXT,
                recipient: { signingOrder: 1, role: RecipientRole.SIGNER },
              },
            })
          : lockedFields;
        const dateFields = setReadOnlyDate
          ? readOnlyDateCandidates.filter((field) => {
              if (field.type !== FieldType.TEXT) {
                return false;
              }
              const meta = ZTextFieldMeta.safeParse(field.fieldMeta);
              return (
                meta.success &&
                meta.data.readOnly === true &&
                meta.data.label?.trim() === PERSONAL_ONBOARDING_EFFECTIVE_DATE_LABEL
              );
            })
          : [];
        const signingDates =
          setApplicantDate || isFinalPersonalSignature
            ? lockedFields.filter((field) => field.type === FieldType.DATE)
            : [];

        if (
          (setReadOnlyDate && dateFields.length !== 1) ||
          (setApplicantDate && signingDates.length !== 1)
        ) {
          throw new AppError(AppErrorCode.INVALID_REQUEST, {
            message: 'The personal appointment template is missing its completion date fields',
          });
        }

        const date = DateTime.fromJSDate(signedAt)
          .setZone(envelope.documentMeta?.timezone ?? DEFAULT_DOCUMENT_TIME_ZONE)
          .toFormat(envelope.documentMeta?.dateFormat ?? DEFAULT_DOCUMENT_DATE_FORMAT);

        await tx.field.updateMany({
          where: { id: { in: [...dateFields, ...signingDates].map((field) => field.id) } },
          data: { customText: date, inserted: true },
        });
      }

      await tx.recipient.update({
        where: {
          id: recipient.id,
        },
        data: {
          signingStatus: SigningStatus.SIGNED,
          signedAt,
          name: recipientName,
          email: recipientEmail,
        },
      });

      if (recipientEmail !== recipient.email || recipientName !== recipient.name) {
        await tx.documentAuditLog.create({
          data: createDocumentAuditLogData({
            type: DOCUMENT_AUDIT_LOG_TYPE.RECIPIENT_UPDATED,
            envelopeId: envelope.id,
            user: {
              name: recipientName,
              email: recipientEmail,
            },
            requestMetadata,
            data: {
              recipientEmail: recipient.email,
              recipientName: recipient.name,
              recipientId: recipient.id,
              recipientRole: recipient.role,
              changes: [
                {
                  type: RECIPIENT_DIFF_TYPE.NAME,
                  from: recipient.name,
                  to: recipientName,
                },
                {
                  type: RECIPIENT_DIFF_TYPE.EMAIL,
                  from: recipient.email,
                  to: recipientEmail,
                },
              ],
            },
          }),
        });
      }

      const authOptions = extractDocumentAuthMethods({
        documentAuth: envelope.authOptions,
        recipientAuth: recipient.authOptions,
      });

      await tx.documentAuditLog.create({
        data: createDocumentAuditLogData({
          type: DOCUMENT_AUDIT_LOG_TYPE.DOCUMENT_RECIPIENT_COMPLETED,
          envelopeId: envelope.id,
          user: {
            name: recipientName,
            email: recipientEmail,
          },
          requestMetadata,
          data: {
            recipientEmail: recipientEmail,
            recipientName: recipientName,
            recipientId: recipient.id,
            recipientRole: recipient.role,
            actionAuth: authOptions.derivedRecipientActionAuth,
          },
        }),
      });

      if (isFormalOnboarding) {
        return null;
      }

      // Persist a dictated recipient under the same lock as the signature. A
      // distribution retry must see the intended address even if enqueueing fails.
      const nextRecipient = await tx.recipient.findFirst({
        select: { id: true, name: true, email: true, role: true },
        where: {
          envelopeId: envelope.id,
          signingStatus: SigningStatus.NOT_SIGNED,
          role: { not: RecipientRole.CC },
        },
        orderBy: [{ signingOrder: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }],
      });
      if (
        nextRecipient &&
        sequential &&
        nextSigner &&
        envelope.documentMeta?.allowDictateNextSigner
      ) {
        await tx.documentAuditLog.create({
          data: createDocumentAuditLogData({
            type: DOCUMENT_AUDIT_LOG_TYPE.RECIPIENT_UPDATED,
            envelopeId: envelope.id,
            user: {
              name: recipientName,
              email: recipientEmail,
            },
            requestMetadata,
            data: {
              recipientEmail: nextRecipient.email,
              recipientName: nextRecipient.name,
              recipientId: nextRecipient.id,
              recipientRole: nextRecipient.role,
              changes: [
                {
                  type: RECIPIENT_DIFF_TYPE.NAME,
                  from: nextRecipient.name,
                  to: nextSigner.name,
                },
                {
                  type: RECIPIENT_DIFF_TYPE.EMAIL,
                  from: nextRecipient.email,
                  to: nextSigner.email,
                },
              ],
            },
          }),
        });

        await tx.recipient.update({
          where: { id: nextRecipient.id },
          data: { name: nextSigner.name, email: nextSigner.email, sendStatus: SendStatus.NOT_SENT },
        });
      }

      return nextRecipient;
    },
  );

  const notifyRecipientCompletion = async () => {
    const envelopeWithRelations = await prisma.envelope.findUniqueOrThrow({
      where: { id: envelope.id },
      include: { documentMeta: true, recipients: true },
    });

    await triggerWebhook({
      event: WebhookTriggerEvents.DOCUMENT_RECIPIENT_COMPLETED,
      data: ZWebhookDocumentSchema.parse(
        mapEnvelopeToWebhookDocumentPayload(envelopeWithRelations),
      ),
      userId: envelope.userId,
      teamId: envelope.teamId,
    });
  };

  const queueRecipientSignedEmail = async () => {
    await jobs.triggerJob({
      name: 'send.recipient.signed.email',
      payload: {
        documentId: legacyDocumentId,
        recipientId: recipient.id,
      },
    });
  };

  const notifyDocumentSigned = async () => {
    const document = await prisma.envelope.findFirstOrThrow({
      where: { id: envelope.id, type: EnvelopeType.DOCUMENT },
      include: { documentMeta: true, recipients: true },
    });

    await triggerWebhook({
      event: WebhookTriggerEvents.DOCUMENT_SIGNED,
      data: ZWebhookDocumentSchema.parse(mapEnvelopeToWebhookDocumentPayload(document)),
      userId: document.userId,
      teamId: document.teamId ?? undefined,
    });
  };

  const queueSealIfReady = async () => {
    const haveAllRecipientsSigned = await prisma.envelope.findFirst({
      where: {
        id: envelope.id,
        recipients: {
          every: {
            OR: [{ signingStatus: SigningStatus.SIGNED }, { role: RecipientRole.CC }],
          },
        },
      },
    });

    if (haveAllRecipientsSigned) {
      await jobs.triggerJob({
        name: 'internal.seal-document',
        payload: {
          documentId: legacyDocumentId,
          requestMetadata,
        },
      });
    }
  };

  if (isFormalOnboarding) {
    // A signed recipient cannot repeat completion after a notification failure.
    // Keep the next party eligible for a distribution retry until delivery succeeds.
    const advanceSigning = async () => {
      if (recipient.signingOrder !== 1) {
        await queueSealIfReady();
        return;
      }

      const nextRecipient = await prisma.recipient.findFirst({
        where: {
          envelopeId: envelope.id,
          signingOrder: 2,
          role: RecipientRole.SIGNER,
          signingStatus: SigningStatus.NOT_SIGNED,
          sendStatus: SendStatus.NOT_SENT,
        },
        select: { id: true },
      });

      if (nextRecipient) {
        await jobs.triggerJob({
          name: 'send.signing.requested.email',
          payload: {
            userId: envelope.userId,
            documentId: legacyDocumentId,
            recipientId: nextRecipient.id,
            forceOnboardingInvite: true,
            requestMetadata,
          },
        });
      }
    };

    const [advance, ...notifications] = await Promise.allSettled([
      advanceSigning(),
      notifyRecipientCompletion(),
      queueRecipientSignedEmail(),
      notifyDocumentSigned(),
    ]);
    if (advance.status === 'rejected') {
      logger.error({
        msg: 'Could not advance formal onboarding signing',
        documentId: legacyDocumentId,
      });
    }
    if (notifications.some((notification) => notification.status === 'rejected')) {
      logger.error({
        msg: 'Could not notify formal onboarding signature',
        documentId: legacyDocumentId,
      });
    }
    return;
  }

  // Notifications cannot roll back a committed signature. Keep a failed
  // invitation eligible for redistribution, and never mark it sent here.
  const advanceSigning = async () => {
    if (!pendingRecipient) {
      await queueSealIfReady();
    } else if (
      sequential &&
      extractDerivedDocumentEmailSettings(envelope.documentMeta).recipientSigningRequest
    ) {
      await jobs.triggerJob({
        name: 'send.signing.requested.email',
        payload: {
          userId: envelope.userId,
          documentId: legacyDocumentId,
          recipientId: pendingRecipient.id,
          requestMetadata,
        },
      });
    }
  };

  const [advance, ...notifications] = await Promise.allSettled([
    advanceSigning(),
    notifyRecipientCompletion(),
    queueRecipientSignedEmail(),
    pendingRecipient && sendPendingEmail({ id, recipientId: recipient.id }),
  ]);

  if (advance.status === 'rejected') {
    logger.error({ msg: 'Could not advance document signing', documentId: legacyDocumentId });
  }
  if (notifications.some((notification) => notification.status === 'rejected')) {
    logger.error({ msg: 'Could not notify document recipient', documentId: legacyDocumentId });
  }
  try {
    await notifyDocumentSigned();
  } catch {
    logger.error({ msg: 'Could not notify document signature', documentId: legacyDocumentId });
  }
};
