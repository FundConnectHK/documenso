import { DEFAULT_DOCUMENT_DATE_FORMAT } from '@documenso/lib/constants/date-formats';
import { DEFAULT_DOCUMENT_TIME_ZONE } from '@documenso/lib/constants/time-zones';
import { DOCUMENT_AUDIT_LOG_TYPE, RECIPIENT_DIFF_TYPE } from '@documenso/lib/types/document-audit-logs';
import type { RequestMetadata } from '@documenso/lib/universal/extract-request-metadata';
import { fieldsContainUnsignedRequiredField } from '@documenso/lib/utils/advanced-fields-helpers';
import { createDocumentAuditLogData } from '@documenso/lib/utils/document-audit-logs';
import { prisma } from '@documenso/prisma';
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
import { FORMAL_ONBOARDING_DRAFT_EXTERNAL_ID_PATTERN, PERSONAL_ONBOARDING_EFFECTIVE_DATE_LABEL } from '@documenso/lib/constants/onboarding';
import { isBase64Image } from '@documenso/lib/constants/signatures';
import { ZTextFieldMeta } from '@documenso/lib/types/field-meta';
import { isFieldUnsignedAndRequired } from '@documenso/lib/utils/advanced-fields-helpers';

import { AppError, AppErrorCode } from '../../errors/app-error';
import { jobs } from '../../jobs/client';
import type { TRecipientAccessAuth } from '../../types/document-auth';
import { DocumentAuth } from '../../types/document-auth';
import { isTspEnvelope } from '../../types/signature-level';
import { mapEnvelopeToWebhookDocumentPayload, ZWebhookDocumentSchema } from '../../types/webhook-payload';
import { extractDocumentAuthMethods } from '../../utils/document-auth';
import type { EnvelopeIdOptions } from '../../utils/envelope';
import { mapSecondaryIdToDocumentId, unsafeBuildEnvelopeIdQuery } from '../../utils/envelope';
import { logger } from '../../utils/logger';
import { getRecipientsInActiveSigningStep, isRecipientTurnBySigningOrder } from '../../utils/recipient-groups';
import { assertRecipientNotExpired, isRecipientBefore } from '../../utils/recipients';
import { assertRateLimit } from '../rate-limit/rate-limit-middleware';
import { verifyOnboardingIntentEmailRateLimit } from '../rate-limit/rate-limits';
import { getIsRecipientsTurnToSign } from '../recipient/get-is-recipient-turn';
import { assertSenderNotDisabled } from '../user/assert-user-not-disabled';
import { triggerWebhook } from '../webhooks/trigger/trigger-webhook';
import { isRecipientAuthorized } from './is-recipient-authorized';
import { getOnboardingIntentSigningMode, hasOnboardingIntentSigningAccess } from './onboarding-intent-signing';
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
  intentSignature?: { fieldId: number; value: string };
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
  intentSignature,
  requestMetadata,
  nextSigner: dictatedNextSigner,
  recipientOverride,
}: CompleteDocumentWithTokenOptions) => {
  const envelope = await prisma.envelope.findFirst({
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

  // The most common cause is a stale signing page: the document was deleted,
  // or the recipient was removed, after the link was opened. Surface a
  // NOT_FOUND instead of leaking a Prisma P2025 as a 500.
  if (!envelope) {
    throw new AppError(AppErrorCode.NOT_FOUND, {
      message: 'Document not found for the provided signing token',
      statusCode: 404,
    });
  }

  await assertSenderNotDisabled({ userId: envelope.userId });

  const legacyDocumentId = mapSecondaryIdToDocumentId(envelope.secondaryId);

  if (envelope.recipients.length === 0) {
    throw new AppError(AppErrorCode.NOT_FOUND, {
      message: `Document ${envelope.id} has no recipient with the provided token`,
      statusCode: 404,
    });
  }

  const [recipient] = envelope.recipients;
  const externalId = envelope.externalId ?? '';
  const intentSigningMode = getOnboardingIntentSigningMode(externalId);
  const isIntentAgreement = intentSigningMode !== null;
  const formalKind = FORMAL_ONBOARDING_DRAFT_EXTERNAL_ID_PATTERN.exec(externalId)?.[1];
  const isFormalOnboarding = formalKind !== undefined;

  // A retried or duplicate completion request for an already signed
  // recipient throws a code the router resolves idempotently. This must be
  // checked before the envelope status guard since the envelope may have
  // been completed and sealed by the recipient's original request.
  if (recipient.signingStatus === SigningStatus.SIGNED) {
    throw new AppError(AppErrorCode.RECIPIENT_ALREADY_SIGNED, {
      message: `Recipient ${recipient.id} has already signed`,
      statusCode: 400,
    });
  }

  if (envelope.status !== DocumentStatus.PENDING) {
    const envelopeStatusErrorCode: Record<DocumentStatus, AppErrorCode> = {
      [DocumentStatus.DRAFT]: AppErrorCode.ENVELOPE_DRAFT,
      [DocumentStatus.COMPLETED]: AppErrorCode.ENVELOPE_COMPLETED,
      [DocumentStatus.REJECTED]: AppErrorCode.ENVELOPE_REJECTED,
      [DocumentStatus.CANCELLED]: AppErrorCode.ENVELOPE_CANCELLED,
      // Unreachable: guarded by the status check above.
      [DocumentStatus.PENDING]: AppErrorCode.INVALID_REQUEST,
    };

    throw new AppError(envelopeStatusErrorCode[envelope.status], {
      message: `Document ${envelope.id} must be pending to be completed, found ${envelope.status}`,
      statusCode: 400,
    });
  }

  assertRecipientNotExpired(recipient);

  if (recipient.signingStatus === SigningStatus.REJECTED) {
    throw new AppError(AppErrorCode.UNKNOWN_ERROR, {
      message: 'Recipient has already rejected the document',
      statusCode: 400,
    });
  }

  if (isIntentAgreement) {
    if (!hasOnboardingIntentSigningAccess(envelope, recipient)) {
      throw new AppError(AppErrorCode.INVALID_REQUEST, {
        message: 'Onboarding intent agreement requires a valid signing invitation',
      });
    }

    if (
      intentSigningMode === 'email_otp' &&
      (accessAuthOptions?.type !== DocumentAuth.TWO_FACTOR_AUTH || accessAuthOptions.method !== 'email')
    ) {
      throw new AppError(AppErrorCode.TWO_FACTOR_AUTH_FAILED, {
        message: 'The recipient email verification code is required',
      });
    }

    if (!intentSignature?.value.trim()) {
      throw new AppError(AppErrorCode.UNSIGNED_FIELDS, {
        message: 'A new signature is required to complete the onboarding intent agreement',
      });
    }

    if (intentSigningMode === 'email_otp') {
      assertRateLimit(
        await verifyOnboardingIntentEmailRateLimit.check({
          ip: requestMetadata?.ipAddress ?? 'unknown',
          identifier: `${envelope.id}:${recipient.id}`,
        }),
      );
    }
  }

  if (envelope.documentMeta?.signingOrder === DocumentSigningOrder.SEQUENTIAL) {
    const isRecipientsTurn = await getIsRecipientsTurnToSign({
      token: recipient.token,
    });

    if (!isRecipientsTurn) {
      throw new AppError(AppErrorCode.RECIPIENT_OUT_OF_TURN, {
        message: `Recipient ${recipient.id} attempted to complete the document before it was their turn`,
        statusCode: 400,
      });
    }
  }

  const signingFieldScope = { envelopeId: envelope.id, recipientId: recipient.id };
  const submittedSignature = isIntentAgreement ? intentSignature : undefined;
  const fields = await prisma.field.findMany({ where: signingFieldScope });
  assertRequiredSigningFields(
    fields.filter((field) => field.id !== submittedSignature?.fieldId && !(envelope.internalVersion === 2 && field.type === FieldType.DATE)),
    recipient.id,
  );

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

    if (!isIntentAgreement) {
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
  }

  await withLockedSigningSession({ envelopeId: envelope.id, recipientId: recipient.id, token }, async (tx, current) => {
    let lockedFields = await tx.field.findMany({ where: signingFieldScope });
    const signedAt = new Date();
    const uninsertedDateFields = lockedFields.filter((field) => field.type === FieldType.DATE && !field.inserted);
    // Auto-insert all un-inserted date fields for V2 envelopes at completion time.
    if (envelope.internalVersion === 2 && uninsertedDateFields.length > 0) {
      const formattedDate = DateTime.fromJSDate(signedAt)
        .setZone(envelope.documentMeta?.timezone ?? DEFAULT_DOCUMENT_TIME_ZONE)
        .toFormat(envelope.documentMeta?.dateFormat ?? DEFAULT_DOCUMENT_DATE_FORMAT);

      const newDateFieldValues = {
        customText: formattedDate,
        inserted: true,
      };

      await tx.field.updateMany({
        where: {
          id: {
            in: uninsertedDateFields.map((field) => field.id),
          },
        },
        data: {
          ...newDateFieldValues,
        },
      });

      // Create audit log entries for each auto-inserted date field.
      await tx.documentAuditLog.createMany({
        data: uninsertedDateFields.map((field) =>
          createDocumentAuditLogData({
            type: DOCUMENT_AUDIT_LOG_TYPE.DOCUMENT_FIELD_INSERTED,
            envelopeId: envelope.id,
            user: {
              email: recipientEmail,
              name: recipientName,
            },
            requestMetadata,
            data: {
              recipientEmail: recipientEmail,
              recipientId: recipient.id,
              recipientName: recipientName,
              recipientRole: recipient.role,
              fieldId: field.secondaryId,
              field: {
                type: FieldType.DATE,
                data: formattedDate,
              },
            },
          }),
        ),
      });

      // Update the local fields array so the subsequent validation check passes.
      lockedFields = lockedFields.map((field) => {
        if (field.type === FieldType.DATE && !field.inserted) {
          return {
            ...field,
            ...newDateFieldValues,
          };
        }

        return field;
      });
    }


    assertRequiredSigningFields(
      lockedFields.filter((field) => field.id !== submittedSignature?.fieldId),
      recipient.id,
    );

    if (isIntentAgreement) {
      if (
        current.envelope.externalId !== envelope.externalId ||
        current.recipient.email !== recipient.email ||
        current.recipient.name !== recipient.name ||
        current.recipient.documentDeletedAt ||
        !hasOnboardingIntentSigningAccess(current.envelope, current.recipient)
      ) {
        throw new AppError(AppErrorCode.INVALID_REQUEST, {
          message: 'Onboarding intent agreement invitation details have changed',
        });
      }

      // The current signing session commits its own signature. A previously saved
      // field cannot stand in for the signature submitted by this recipient.
      const signatureFields = lockedFields.filter(
        (field) => field.type === FieldType.SIGNATURE || field.type === FieldType.FREE_SIGNATURE,
      );
      const [signatureField] = signatureFields;
      if (
        !submittedSignature ||
        signatureFields.length !== 1 ||
        signatureField.type !== FieldType.SIGNATURE ||
        signatureField.id !== submittedSignature.fieldId ||
        signatureField.fieldMeta?.readOnly
      ) {
        throw new AppError(AppErrorCode.INVALID_REQUEST, {
          message: 'The submitted signature does not match the onboarding intent signature field',
        });
      }

      const signatureValue = submittedSignature.value.trim();
      const isDrawnSignature = isBase64Image(signatureValue);
      if (envelope.documentMeta?.typedSignatureEnabled === false && !isDrawnSignature) {
        throw new AppError(AppErrorCode.INVALID_BODY, {
          message: 'Typed signatures are not allowed. Please draw your signature',
        });
      }

      const signatureData = {
        recipientId: recipient.id,
        signatureImageAsBase64: isDrawnSignature ? signatureValue : null,
        typedSignature: isDrawnSignature ? null : signatureValue,
        created: signedAt,
      };
      await tx.signature.upsert({
        where: { fieldId: signatureField.id },
        create: { fieldId: signatureField.id, ...signatureData },
        update: signatureData,
      });
      await tx.field.update({
        where: { id: signatureField.id },
        data: { inserted: true, customText: '' },
      });

      if (intentSigningMode === 'email_otp') {
        await tx.documentAuditLog.create({
          data: createDocumentAuditLogData({
            type: DOCUMENT_AUDIT_LOG_TYPE.DOCUMENT_ACCESS_AUTH_2FA_VALIDATED,
            envelopeId: envelope.id,
            requestMetadata,
            data: {
              recipientId: recipient.id,
              recipientName: recipient.name,
              recipientEmail: recipient.email,
              verificationMethod: 'email',
              signatureVerified: true,
            },
          }),
        });
      }

      await tx.documentAuditLog.create({
        data: createDocumentAuditLogData({
          type: DOCUMENT_AUDIT_LOG_TYPE.DOCUMENT_FIELD_INSERTED,
          envelopeId: envelope.id,
          user: { name: recipient.name, email: recipient.email },
          requestMetadata,
          data: {
            recipientId: recipient.id,
            recipientName: recipient.name,
            recipientEmail: recipient.email,
            recipientRole: recipient.role,
            fieldId: signatureField.secondaryId,
            field: { type: FieldType.SIGNATURE, data: signatureValue },
          },
        }),
      });
    }

    const isLegacyPersonal = externalId.startsWith('service-core-tianlong-individual-');
    const setApplicantDate = isLegacyPersonal || (formalKind === 'personal' && current.recipient.signingOrder === 1);
    // The agreement takes effect on the date of its last signature. The existing
    // effective-date field belongs to the applicant's fields in the template.
    const isFinalPersonalSignature = formalKind === 'personal' && current.recipient.signingOrder === 2;
    const setReadOnlyDate = isIntentAgreement || isLegacyPersonal || isFinalPersonalSignature;

    if (recipient.role === RecipientRole.SIGNER && (setReadOnlyDate || setApplicantDate)) {
      const dateLabel = isIntentAgreement ? '簽署日期' : PERSONAL_ONBOARDING_EFFECTIVE_DATE_LABEL;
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
            if (field.type !== FieldType.TEXT) return false;
            const meta = ZTextFieldMeta.safeParse(field.fieldMeta);
            return meta.success && meta.data.readOnly === true && meta.data.label?.trim() === dateLabel;
          })
        : [];
      const signingDates =
        setApplicantDate || isFinalPersonalSignature
          ? lockedFields.filter((field) => field.type === FieldType.DATE)
          : [];

      if ((setReadOnlyDate && dateFields.length !== 1) || (setApplicantDate && signingDates.length !== 1)) {
        throw new AppError(AppErrorCode.INVALID_REQUEST, {
          message: isIntentAgreement
            ? 'The onboarding intent template must have one read-only signing date field'
            : 'The personal appointment template is missing its completion date fields',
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

    const { count: updatedRecipientCount } = await tx.recipient.updateMany({
      where: {
        id: recipient.id,
        signingStatus: {
          not: SigningStatus.SIGNED,
        },
      },
      data: {
        signingStatus: SigningStatus.SIGNED,
        signedAt,
        name: recipientName,
        email: recipientEmail,
      },
    });

    // A concurrent request completed the recipient between our initial read
    // and this transaction. Abort so the winning request handles all side
    // effects, the router resolves this code idempotently.
    if (updatedRecipientCount === 0) {
      throw new AppError(AppErrorCode.RECIPIENT_ALREADY_SIGNED, {
        message: `Recipient ${recipient.id} has already signed`,
        statusCode: 400,
      });
    }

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
          ...(intentSigningMode === 'email_link' && { intentSigningMode }),
        },
      }),
    });
  });

  const notifyRecipientCompletion = async () => {
    const envelopeWithRelations = await prisma.envelope.findUniqueOrThrow({
      where: { id: envelope.id },
      include: { documentMeta: true, recipients: true },
    });

    await triggerWebhook({
      event: WebhookTriggerEvents.DOCUMENT_RECIPIENT_COMPLETED,
      data: ZWebhookDocumentSchema.parse(mapEnvelopeToWebhookDocumentPayload(envelopeWithRelations)),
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

  if (isIntentAgreement) {
    // The verified signature is already committed. Notifications must not prevent
    // queuing the seal, and a failed queue call can be recovered by the retry route.
    const [seal, ...notifications] = await Promise.allSettled([
      queueSealIfReady(),
      notifyRecipientCompletion(),
      queueRecipientSignedEmail(),
      notifyDocumentSigned(),
    ]);
    if (seal.status === 'rejected') {
      logger.error({
        msg: 'Could not enqueue onboarding intent seal',
        documentId: legacyDocumentId,
      });
    }
    if (notifications.some((notification) => notification.status === 'rejected')) {
      logger.error({
        msg: 'Could not notify onboarding intent completion',
        documentId: legacyDocumentId,
      });
    }
    return;
  }

  await notifyRecipientCompletion();
  await queueRecipientSignedEmail();

  const pendingRecipients = await prisma.recipient.findMany({
    select: {
      id: true,
      signingOrder: true,
      signingStatus: true,
      name: true,
      email: true,
      role: true,
    },
    where: {
      envelopeId: envelope.id,
      signingStatus: {
        not: SigningStatus.SIGNED,
      },
      role: {
        not: RecipientRole.CC,
      },
    },
    // Composite sort so our next recipient is always the one with the lowest signing order or id
    // if there is a tie.
    orderBy: [{ signingOrder: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }],
  });

  if (pendingRecipients.length > 0) {
    await jobs.triggerJob({
      name: 'send.document.pending.email',
      payload: {
        envelopeId: envelope.id,
        recipientId: recipient.id,
      },
    });

    if (envelope.documentMeta?.signingOrder === DocumentSigningOrder.SEQUENTIAL) {
      const sequencing = { strictlySequential: isTspEnvelope(envelope) };

      const nextRecipients = getRecipientsInActiveSigningStep(pendingRecipients, sequencing);

      // Peers still pending in the current step are not the "next" step:
      // nobody advances until the whole group has completed.
      const hasCompletedCurrentStep = nextRecipients.every((pendingRecipient) =>
        isRecipientBefore(recipient, pendingRecipient, sequencing),
      );

      if (
        nextRecipients.length > 0 &&
        hasCompletedCurrentStep &&
        // Ensure that the next recipient can actually act on the document.
        isRecipientTurnBySigningOrder(pendingRecipients, nextRecipients[0], sequencing)
      ) {
        // Dictation is only allowed when advancing to a single-recipient step.
        const canDictateNextSigner =
          Boolean(dictatedNextSigner) &&
          Boolean(envelope.documentMeta?.allowDictateNextSigner) &&
          nextRecipients.length === 1;

        if (canDictateNextSigner && dictatedNextSigner) {
          await prisma.$transaction(async (tx) => {
            const [nextRecipient] = nextRecipients;

            await tx.recipient.update({
              where: { id: nextRecipient.id },
              data: {
                sendStatus: SendStatus.SENT,
                sentAt: new Date(),
                name: dictatedNextSigner.name,
                email: dictatedNextSigner.email.toLowerCase(),
              },
            });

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
                      to: dictatedNextSigner.name,
                    },
                    {
                      type: RECIPIENT_DIFF_TYPE.EMAIL,
                      from: nextRecipient.email,
                      to: dictatedNextSigner.email.toLowerCase(),
                    },
                  ],
                },
              }),
            });
          });
        } else {
          await prisma.recipient.updateMany({
            where: {
              id: {
                in: nextRecipients.map((nextRecipient) => nextRecipient.id),
              },
            },
            data: {
              sendStatus: SendStatus.SENT,
              sentAt: new Date(),
            },
          });
        }

        await Promise.allSettled(
          nextRecipients.map((nextRecipient) =>
            jobs.triggerJob({
              name: 'send.signing.requested.email',
              payload: {
                userId: envelope.userId,
                documentId: legacyDocumentId,
                recipientId: nextRecipient.id,
                requestMetadata,
              },
            }),
          ),
        );
      }
    }
  }

  await queueSealIfReady();

  await notifyDocumentSigned();
};
