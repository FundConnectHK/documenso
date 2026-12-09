import type { TEnvelopeExpirationPeriod } from '../../constants/envelope-expiration';

import type { Prisma } from '@prisma/client';
import {
  DocumentDistributionMethod,
  DocumentSigningOrder,
  DocumentSource,
  EnvelopeType,
  type Field,
  FieldType,
  FolderType,
  type Recipient,
  RecipientRole,
  SendStatus,
  SigningStatus,
  WebhookTriggerEvents,
} from '@prisma/client';
import { DateTime } from 'luxon';
import { match } from 'ts-pattern';
import { nanoid, prefixedId } from '@documenso/lib/universal/id';
import { prisma } from '@documenso/prisma';
import { isSignatureFieldType } from '@documenso/prisma/guards/is-signature-field';
import { DEFAULT_DOCUMENT_DATE_FORMAT } from '../../constants/date-formats';
import type { SupportedLanguageCodes } from '../../constants/i18n';
import {
  FORMAL_ONBOARDING_DRAFT_EXTERNAL_ID_PATTERN,
  ONBOARDING_INTENT_DRAFT_EXTERNAL_ID_PATTERN,
  PERSONAL_ONBOARDING_EFFECTIVE_DATE_LABEL,
} from '../../constants/onboarding';
import { AppError, AppErrorCode } from '../../errors/app-error';
import { DOCUMENT_AUDIT_LOG_TYPE } from '../../types/document-audit-logs';
import { ZRecipientAuthOptionsSchema } from '../../types/document-auth';
import type { TDocumentEmailSettings } from '../../types/document-email';
import type {
  TCheckboxFieldMeta,
  TDropdownFieldMeta,
  TFieldMetaPrefillFieldsSchema,
  TNumberFieldMeta,
  TRadioFieldMeta,
  TTextFieldMeta,
} from '../../types/field-meta';
import {
  ZBaseFieldMeta,
  ZCheckboxFieldMeta,
  ZDateFieldMeta,
  ZDropdownFieldMeta,
  ZFieldMetaSchema,
  ZRadioFieldMeta,
  ZSignatureFieldMeta,
  ZTextFieldMeta,
} from '../../types/field-meta';
import { mapEnvelopeToWebhookDocumentPayload, ZWebhookDocumentSchema } from '../../types/webhook-payload';
import type { ApiRequestMetadata } from '../../universal/extract-request-metadata';
import { getFileServerSide } from '../../universal/upload/get-file.server';
import { putNormalizedPdfFileServerSide } from '../../universal/upload/put-file.server';
import { extractDerivedDocumentMeta } from '../../utils/document';
import { createDocumentAuditLogData } from '../../utils/document-audit-logs';
import {
  createDocumentAuthOptions,
  createRecipientAuthOptions,
  extractDocumentAuthMethods,
} from '../../utils/document-auth';
import type { EnvelopeIdOptions } from '../../utils/envelope';
import { mapSecondaryIdToTemplateId } from '../../utils/envelope';
import { toCheckboxCustomText, toRadioCustomText } from '../../utils/fields';
import { buildTeamWhereQuery } from '../../utils/teams';
import { hasOnboardingIntentSigningAccess } from '../document/onboarding-intent-signing';
import { getEnvelopeWhereInput } from '../envelope/get-envelope-by-id';
import { incrementDocumentId } from '../envelope/increment-id';
import { ZSignatureLevelSchema } from '../../types/signature-level';
import { buildEnvelopeContentCopyData } from '../../utils/envelope-content';
import { assertOrganisationRatesAndLimits } from '../rate-limit/assert-organisation-rates-and-limits';
import { assignOmittedRecipientSigningOrders } from '../recipient/assign-omitted-recipient-signing-orders';
import { assertCompatibleRecipientGrouping } from '../signature-level/assert-compatible-recipient-grouping';
import { assertCompatibleRecipientRole } from '../signature-level/assert-compatible-recipient-role';
import { resolveSignatureLevel } from '../signature-level/resolve-signature-level';
import { getTeamSettings } from '../team/get-team-settings';
import { triggerWebhook } from '../webhooks/trigger/trigger-webhook';

type FinalRecipient = Pick<Recipient, 'name' | 'email' | 'role' | 'authOptions' | 'signingOrder' | 'token'> & {
  templateRecipientId: number;
  fields: Field[];
};

type FieldToCreatePayload = Omit<Field, 'id' | 'secondaryId' | 'fieldMeta'> & {
  fieldMeta: Prisma.JsonValue | null;
  displayValueForRichText?: string;
};

export type CreateDocumentFromTemplateOptions = {
  id: EnvelopeIdOptions;
  externalId?: string | null;
  envelopeId?: string;
  userId: number;
  teamId: number;
  recipients: {
    id: number;
    name?: string;
    email: string;
    signingOrder?: number | null;
  }[];
  folderId?: string;
  prefillFields?: TFieldMetaPrefillFieldsSchema[];

  /**
   * Template field IDs (from the template) to mark as rich text signing area.
   * Each must be a SIGNATURE type field. Each recipient can have multiple (e.g., signature and stamp).
   */
  richTextSigningAreaFieldIds?: number[];

  customDocumentData?: {
    documentDataId: string;

    /**
     * The envelope item ID which will be updated to use the custom document data.
     *
     * If undefined, will use the first envelope item. This is done for backwards compatibility reasons.
     */
    envelopeItemId?: string;
  }[];

  attachments?: Array<{
    label: string;
    data: string;
    type?: 'link';
  }>;

  includeContents?: boolean;

  /**
   * Values that will override the predefined values in the template.
   */
  override?: {
    title?: string;
    subject?: string;
    message?: string;
    timezone?: string;
    password?: string;
    dateFormat?: string;
    redirectUrl?: string;
    signingOrder?: DocumentSigningOrder;
    language?: SupportedLanguageCodes;
    distributionMethod?: DocumentDistributionMethod;
    allowDictateNextSigner?: boolean;
    emailSettings?: TDocumentEmailSettings;
    typedSignatureEnabled?: boolean;
    uploadSignatureEnabled?: boolean;
    drawSignatureEnabled?: boolean;
    envelopeExpirationPeriod?: TEnvelopeExpirationPeriod | null;
  };
  requestMetadata: ApiRequestMetadata;
};

const getUpdatedFieldMeta = (field: Field, prefillField?: TFieldMetaPrefillFieldsSchema) => {
  if (!prefillField) {
    return field.fieldMeta;
  }

  const advancedField = ['NUMBER', 'RADIO', 'CHECKBOX', 'DROPDOWN', 'TEXT'].includes(field.type);

  if (!advancedField) {
    throw new AppError(AppErrorCode.INVALID_BODY, {
      message: `Field ${field.id} is not an advanced field and cannot have field meta information. Allowed types: NUMBER, RADIO, CHECKBOX, DROPDOWN, TEXT.`,
    });
  }

  // We've already validated that the field types match at a higher level
  // Start with the existing field meta or an empty object
  const existingMeta = field.fieldMeta || {};
  const existingBaseMeta = ZBaseFieldMeta.safeParse(existingMeta).data;

  // Apply type-specific updates based on the prefill field type using ts-pattern
  return match(prefillField)
    .with({ type: 'text' }, (field) => {
      if (typeof field.value !== 'string') {
        throw new AppError(AppErrorCode.INVALID_BODY, {
          message: `Invalid value for TEXT field ${field.id}: expected string, got ${typeof field.value}`,
        });
      }

      const meta: TTextFieldMeta = {
        ...existingMeta,
        type: 'text',
        label: field.label ?? existingBaseMeta?.label,
        placeholder: field.placeholder ?? existingBaseMeta?.placeholder,
        text: field.value,
      };

      return meta;
    })
    .with({ type: 'number' }, (field) => {
      if (typeof field.value !== 'string') {
        throw new AppError(AppErrorCode.INVALID_BODY, {
          message: `Invalid value for NUMBER field ${field.id}: expected string, got ${typeof field.value}`,
        });
      }

      const meta: TNumberFieldMeta = {
        ...existingMeta,
        type: 'number',
        label: field.label ?? existingBaseMeta?.label,
        placeholder: field.placeholder ?? existingBaseMeta?.placeholder,
        value: field.value,
      };

      return meta;
    })
    .with({ type: 'radio' }, (field) => {
      const result = ZRadioFieldMeta.safeParse(existingMeta);

      if (!result.success) {
        throw new AppError(AppErrorCode.INVALID_BODY, {
          message: `Invalid field meta for RADIO field ${field.id}`,
        });
      }

      const radioMeta = result.data;

      const useValueById = 'valueById' in field && field.valueById !== undefined;
      if (useValueById) {
        const optionExists = radioMeta.values?.some((option) => option.id === field.valueById);
        if (!optionExists) {
          throw new AppError(AppErrorCode.INVALID_BODY, {
            message: `Option ID ${field.valueById} not found in RADIO field ${field.id}`,
          });
        }
      } else {
        if (typeof field.value !== 'string') {
          throw new AppError(AppErrorCode.INVALID_BODY, {
            message: `Invalid value for RADIO field ${field.id}: expected string or valueById, got ${typeof field.value}`,
          });
        }
        const valueExists = radioMeta.values?.some((option) => option.value === field.value);
        if (!valueExists) {
          throw new AppError(AppErrorCode.INVALID_BODY, {
            message: `Value "${field.value}" not found in options for RADIO field ${field.id}`,
          });
        }
      }

      const newValues = radioMeta.values?.map((option) => ({
        ...option,
        checked: useValueById ? option.id === field.valueById : option.value === field.value,
      }));

      const meta: TRadioFieldMeta = {
        ...existingMeta,
        type: 'radio',
        label: field.label ?? existingBaseMeta?.label,
        values: newValues,
        direction: radioMeta.direction ?? 'vertical',
      };

      return meta;
    })
    .with({ type: 'checkbox' }, (field) => {
      const result = ZCheckboxFieldMeta.safeParse(existingMeta);

      if (!result.success) {
        throw new AppError(AppErrorCode.INVALID_BODY, {
          message: `Invalid field meta for CHECKBOX field ${field.id}`,
        });
      }

      const checkboxMeta = result.data;

      const useValueById = 'valueById' in field && field.valueById !== undefined;
      if (useValueById) {
        const fieldValueById = field.valueById ?? [];
        for (const id of fieldValueById) {
          const optionExists = checkboxMeta.values?.some((option) => option.id === id);
          if (!optionExists) {
            throw new AppError(AppErrorCode.INVALID_BODY, {
              message: `Option ID ${id} not found in CHECKBOX field ${field.id}`,
            });
          }
        }
      } else {
        if (!field.value) {
          throw new AppError(AppErrorCode.INVALID_BODY, {
            message: `Value or valueById is required for CHECKBOX field ${field.id}`,
          });
        }
        const fieldValue = field.value;
        for (const value of fieldValue) {
          const valueExists = checkboxMeta.values?.some((option) => option.value === value);
          if (!valueExists) {
            throw new AppError(AppErrorCode.INVALID_BODY, {
              message: `Value "${value}" not found in options for CHECKBOX field ${field.id}`,
            });
          }
        }
      }

      const newValues = checkboxMeta.values?.map((option) => ({
        ...option,
        checked: useValueById
          ? (field.valueById ?? []).includes(option.id)
          : (field.value ?? []).includes(option.value),
      }));

      const meta: TCheckboxFieldMeta = {
        ...existingMeta,
        type: 'checkbox',
        label: field.label ?? existingBaseMeta?.label,
        values: newValues,
        direction: checkboxMeta.direction ?? 'vertical',
      };

      return meta;
    })
    .with({ type: 'dropdown' }, (field) => {
      const result = ZDropdownFieldMeta.safeParse(existingMeta);

      if (!result.success) {
        throw new AppError(AppErrorCode.INVALID_BODY, {
          message: `Invalid field meta for DROPDOWN field ${field.id}`,
        });
      }

      const dropdownMeta = result.data;

      // Validate that the value exists in the options if values are defined
      const valueExists = dropdownMeta.values?.some((option) => option.value === field.value);

      if (!valueExists) {
        throw new AppError(AppErrorCode.INVALID_BODY, {
          message: `Value "${field.value}" not found in options for DROPDOWN field ${field.id}`,
        });
      }

      const meta: TDropdownFieldMeta = {
        ...existingMeta,
        type: 'dropdown',
        label: field.label ?? existingBaseMeta?.label,
        defaultValue: field.value,
      };

      return meta;
    })
    .otherwise(() => field.fieldMeta);
};

export const createDocumentFromTemplate = async ({
  id,
  externalId,
  envelopeId,
  userId,
  teamId,
  recipients,
  customDocumentData = [],
  override,
  requestMetadata,
  folderId,
  prefillFields,
  richTextSigningAreaFieldIds,
  attachments,
  includeContents = true,
}: CreateDocumentFromTemplateOptions) => {
  const templateInclude = {
    team: { select: { organisationId: true } },
    recipients: {
      include: {
        fields: true,
      },
      // Unordered template recipients are numbered in this sequence.
      orderBy: [
        { signingOrder: { sort: 'asc', nulls: 'last' } },
        { id: 'asc' },
      ] satisfies Prisma.RecipientOrderByWithRelationInput[],
    },
    envelopeItems: {
      include: {
        documentData: true,
      },
    },
    contents: true,
    documentMeta: true,
  } as const;

  const { envelopeWhereInput } = await getEnvelopeWhereInput({
    id,
    type: EnvelopeType.TEMPLATE,
    userId,
    teamId,
  });

  const template = await prisma.envelope.findFirst({ where: envelopeWhereInput, include: templateInclude });

  if (!template) {
    throw new AppError(AppErrorCode.NOT_FOUND, {
      message: 'Template not found',
    });
  }

  if (folderId) {
    const folder = await prisma.folder.findUnique({
      where: {
        id: folderId,
        type: FolderType.DOCUMENT,
        team: buildTeamWhereQuery({ teamId, userId }),
      },
    });

    if (!folder) {
      throw new AppError(AppErrorCode.NOT_FOUND, {
        message: 'Folder not found',
      });
    }
  }

  const legacyTemplateId = mapSecondaryIdToTemplateId(template.secondaryId);
  const finalEnvelopeTitle = override?.title || template.title;

  if (template.envelopeItems.length < 1) {
    throw new AppError(AppErrorCode.INVALID_BODY, {
      message: 'Template must have at least 1 envelope item',
    });
  }

  const settings = await getTeamSettings({
    userId,
    teamId,
  });

  // Check that all the passed in recipient IDs can be associated with a template recipient.
  recipients.forEach((recipient) => {
    const foundRecipient = template.recipients.find((templateRecipient) => templateRecipient.id === recipient.id);

    if (!foundRecipient) {
      throw new AppError(AppErrorCode.INVALID_BODY, {
        message: `Recipient with ID ${recipient.id} not found in the template.`,
      });
    }
  });

  const { documentAuthOption: templateAuthOptions } = extractDocumentAuthMethods({
    documentAuth: template.authOptions,
  });

  const finalRecipients: FinalRecipient[] = template.recipients.map((templateRecipient) => {
    const foundRecipient = recipients.find((recipient) => recipient.id === templateRecipient.id);

    return {
      templateRecipientId: templateRecipient.id,
      fields: templateRecipient.fields,
      name: foundRecipient ? (foundRecipient.name ?? '') : templateRecipient.name,
      email: foundRecipient ? foundRecipient.email : templateRecipient.email,
      role: templateRecipient.role,
      signingOrder: foundRecipient?.signingOrder ?? templateRecipient.signingOrder,
      authOptions: templateRecipient.authOptions,
      token: nanoid(),
    };
  });

  if (
    ONBOARDING_INTENT_DRAFT_EXTERNAL_ID_PATTERN.test(externalId ?? '') &&
    (finalRecipients.length !== 1 ||
      !hasOnboardingIntentSigningAccess(
        { authOptions: template.authOptions, externalId: externalId ?? null },
        finalRecipients[0],
      ))
  ) {
    throw new AppError(AppErrorCode.INVALID_REQUEST, {
      message: 'Onboarding intent template requires one signer with the configured email signing mode',
    });
  }

  const formalKind = FORMAL_ONBOARDING_DRAFT_EXTERNAL_ID_PATTERN.exec(externalId ?? '')?.[1];
  if (formalKind) {
    const signingOrder = override?.signingOrder ?? template.documentMeta?.signingOrder;
    const distributionMethod = override?.distributionMethod ?? template.documentMeta?.distributionMethod;
    const order = finalRecipients.map((recipient) => recipient.signingOrder).sort();

    if (
      recipients.length !== 2 ||
      finalRecipients.length !== 2 ||
      new Set(recipients.map((recipient) => recipient.id)).size !== 2 ||
      new Set(recipients.map((recipient) => recipient.email.trim().toLowerCase())).size !== 2 ||
      order[0] !== 1 ||
      order[1] !== 2 ||
      signingOrder !== DocumentSigningOrder.SEQUENTIAL ||
      distributionMethod !== DocumentDistributionMethod.EMAIL ||
      finalRecipients.some(
        (recipient) =>
          recipient.role !== RecipientRole.SIGNER ||
          !recipient.fields.some((field) => isSignatureFieldType(field.type)),
      )
    ) {
      throw new AppError(AppErrorCode.INVALID_REQUEST, {
        message: 'Formal onboarding requires two distinct, ordered email signers',
      });
    }
  }

  if (formalKind === 'personal') {
    const applicantFields = finalRecipients.find(({ signingOrder }) => signingOrder === 1)?.fields ?? [];
    const eachSignerHasRequiredDate = finalRecipients.every(({ fields }) => {
      const dates = fields.filter((field) => field.type === FieldType.DATE);
      const meta = ZDateFieldMeta.safeParse(dates[0]?.fieldMeta);

      return dates.length === 1 && meta.success && meta.data.required && !meta.data.readOnly;
    });
    const effectiveDates = applicantFields.filter((field) => {
      if (field.type !== FieldType.TEXT) return false;
      const meta = ZTextFieldMeta.safeParse(field.fieldMeta);
      return (
        meta.success &&
        meta.data.readOnly === true &&
        meta.data.required === false &&
        meta.data.label?.trim() === PERSONAL_ONBOARDING_EFFECTIVE_DATE_LABEL
      );
    });
    if (!eachSignerHasRequiredDate || effectiveDates.length !== 1) {
      throw new AppError(AppErrorCode.INVALID_REQUEST, {
        message:
          'Formal personal onboarding requires an editable signing date for each signer and a read-only effective date',
      });
    }
  }

  // Key = original envelope item ID
  // Value = duplicated envelope item ID.
  const oldEnvelopeItemToNewEnvelopeItemIdMap: Record<string, string> = {};

  // Only items given a custom file are tracked, since the template's own files
  // have the pages its contents were placed on.
  const replacedEnvelopeItemPageCounts = new Map<string, number>();

  // Duplicate the envelope item data.
  // Note: This is duplicated in createDocumentFromDirectTemplate
  const duplicateEnvelopeItems = async (database: Pick<typeof prisma, 'documentData'> = prisma) =>
    await Promise.all(
      template.envelopeItems.map(async (item, i) => {
        let documentDataIdToDuplicate = item.documentDataId;

        const foundCustomDocumentData = customDocumentData.find((customDocumentDataItem) => {
          // Handle empty envelopeItemId for backwards compatibility reasons.
          if (customDocumentDataItem.documentDataId && !customDocumentDataItem.envelopeItemId) {
            return true;
          }

          return customDocumentDataItem.envelopeItemId === item.id;
        });

        if (foundCustomDocumentData) {
          documentDataIdToDuplicate = foundCustomDocumentData.documentDataId;
        }

        const documentDataToDuplicate = await database.documentData.findFirst({
          where: {
            id: documentDataIdToDuplicate,
          },
        });

        if (!documentDataToDuplicate) {
          throw new AppError(AppErrorCode.NOT_FOUND, {
            message: 'Document data not found',
          });
        }

        const buffer = await getFileServerSide(documentDataToDuplicate);

        const titleToUse = item.title || finalEnvelopeTitle;

        const { documentData: newDocumentData, filePageCount } = await putNormalizedPdfFileServerSide(
          {
            name: titleToUse,
            type: 'application/pdf',
            arrayBuffer: async () => Promise.resolve(buffer),
          },
          {
            initialData: documentDataToDuplicate.data,
          },
          database,
        );

        if (foundCustomDocumentData) {
          replacedEnvelopeItemPageCounts.set(item.id, filePageCount);
        }

        const newEnvelopeItemId = prefixedId('envelope_item');

        oldEnvelopeItemToNewEnvelopeItemIdMap[item.id] = newEnvelopeItemId;

        return {
          id: newEnvelopeItemId,
          title: titleToUse.endsWith('.pdf') ? titleToUse.slice(0, -4) : titleToUse,
          documentDataId: newDocumentData.id,
          order: item.order !== undefined ? item.order : i + 1,
          richTextContent: item.richTextContent,
          richTextSignatureFieldId: null,
          signingViewMode: item.signingViewMode,
        };
      }),
    );

  // An idempotent request claims its envelope ID before copying any PDF data.
  const envelopeItemsToCreate = envelopeId ? undefined : await duplicateEnvelopeItems();

  // Enforce the organisation document-creation limit before creating the document.
  await assertOrganisationRatesAndLimits({
    organisationId: template.team.organisationId,
    type: 'document',
    count: 1,
  });

  const incrementedDocumentId = await incrementDocumentId();

  // Carry the template's level forward, coercing if the instance mode has
  // changed since the template was created. ZSignatureLevelSchema parses the
  // free-form TEXT column defensively. Resolved before meta extraction so
  // signingOrder picks up the TSP-appropriate default + assertion.
  const signatureLevel = resolveSignatureLevel({
    requested: ZSignatureLevelSchema.parse(template.signatureLevel),
    strict: false,
  });

  const requestedOrderRecipients = finalRecipients.filter((finalRecipient) => {
    const override = recipients.find((recipient) => recipient.id === finalRecipient.templateRecipientId);

    return typeof override?.signingOrder === 'number';
  });

  assertCompatibleRecipientGrouping({
    signatureLevel,
    recipients: requestedOrderRecipients,
    existingRecipients: finalRecipients.filter((recipient) => !requestedOrderRecipients.includes(recipient)),
  });

  const allFinalRecipients = assignOmittedRecipientSigningOrders({
    recipients: finalRecipients,
  });

  for (const recipient of allFinalRecipients) {
    assertCompatibleRecipientRole({ signatureLevel, role: recipient.role });
  }

  const documentMeta = extractDerivedDocumentMeta(
    settings,
    {
      subject: override?.subject || template.documentMeta?.subject,
      message: override?.message || template.documentMeta?.message,
      timezone: override?.timezone || template.documentMeta?.timezone,
      dateFormat: override?.dateFormat || template.documentMeta?.dateFormat,
      redirectUrl: override?.redirectUrl || template.documentMeta?.redirectUrl,
      distributionMethod: override?.distributionMethod || template.documentMeta?.distributionMethod,
      emailSettings: override?.emailSettings || template.documentMeta?.emailSettings,
      signingOrder: override?.signingOrder || template.documentMeta?.signingOrder,
      language: override?.language || template.documentMeta?.language || settings.documentLanguage,
      typedSignatureEnabled: override?.typedSignatureEnabled ?? template.documentMeta?.typedSignatureEnabled,
      uploadSignatureEnabled: override?.uploadSignatureEnabled ?? template.documentMeta?.uploadSignatureEnabled,
      drawSignatureEnabled: override?.drawSignatureEnabled ?? template.documentMeta?.drawSignatureEnabled,
      allowDictateNextSigner: formalKind
        ? false
        : (override?.allowDictateNextSigner ?? template.documentMeta?.allowDictateNextSigner),
      envelopeExpirationPeriod: override?.envelopeExpirationPeriod ?? template.documentMeta?.envelopeExpirationPeriod,
    },
    signatureLevel,
  );

  const createdEnvelopeId = envelopeId ?? prefixedId('envelope');

  const createEnvelope = async (tx: Prisma.TransactionClient) => {
    const metadata = await tx.documentMeta.create({ data: documentMeta });
    const envelope = await tx.envelope.create({
      data: {
        id: createdEnvelopeId,
        secondaryId: incrementedDocumentId.formattedDocumentId,
        type: EnvelopeType.DOCUMENT,
        internalVersion: template.internalVersion,
        signatureLevel,
        qrToken: prefixedId('qr'),
        source: DocumentSource.TEMPLATE,
        externalId: externalId || template.externalId,
        templateId: legacyTemplateId, // The template this envelope was created from.
        userId,
        folderId,
        teamId: template.teamId,
        title: finalEnvelopeTitle,
        envelopeItems: envelopeItemsToCreate && { createMany: { data: envelopeItemsToCreate } },
        authOptions: createDocumentAuthOptions({
          globalAccessAuth: templateAuthOptions.globalAccessAuth,
          globalActionAuth: templateAuthOptions.globalActionAuth,
        }),
        visibility: template.visibility || settings.documentVisibility,
        useLegacyFieldInsertion: template.useLegacyFieldInsertion ?? false,
        documentMetaId: metadata.id,
        recipients: {
          createMany: {
            data: allFinalRecipients.map((recipient) => {
              const authOptions = ZRecipientAuthOptionsSchema.parse(recipient?.authOptions);

              return {
                email: recipient.email.toLowerCase(),
                name: recipient.name,
                role: recipient.role,
                authOptions: createRecipientAuthOptions({
                  accessAuth: authOptions.accessAuth,
                  actionAuth: authOptions.actionAuth,
                }),
                sendStatus: recipient.role === RecipientRole.CC ? SendStatus.SENT : SendStatus.NOT_SENT,
                signingStatus: recipient.role === RecipientRole.CC ? SigningStatus.SIGNED : SigningStatus.NOT_SIGNED,
                signingOrder: recipient.signingOrder,
                token: recipient.token,
              };
            }),
          },
        },
      },
      include: {
        recipients: {
          orderBy: {
            id: 'asc',
          },
        },
      },
    });

    if (envelopeId) {
      const items = await duplicateEnvelopeItems(tx);
      await tx.envelopeItem.createMany({
        data: items.map((item) => ({ ...item, envelopeId: envelope.id })),
      });
    }
    const contentsToCopy = template.contents.filter((content) => {
      const replacedPageCount = replacedEnvelopeItemPageCounts.get(content.envelopeItemId);

      return replacedPageCount === undefined || content.contentMeta.page <= replacedPageCount;
    });

    const contentsToCreate = includeContents
      ? buildEnvelopeContentCopyData({
          contents: contentsToCopy,
          envelopeId: createdEnvelopeId,
          envelopeItemIdMap: oldEnvelopeItemToNewEnvelopeItemIdMap,
        })
      : [];

    if (contentsToCreate.length > 0) {
      await tx.envelopeContent.createMany({
        data: contentsToCreate,
      });
    }

    let fieldsToCreate: FieldToCreatePayload[] = [];
    const templateFieldIds: number[] = [];

    // Get all template field IDs first so we can validate later
    const allTemplateFieldIds = finalRecipients.flatMap((recipient) => recipient.fields.map((field) => field.id));

    if (prefillFields?.length) {
      // Validate that all prefill field IDs exist in the template
      const invalidFieldIds = prefillFields
        .map((prefillField) => prefillField.id)
        .filter((id) => !allTemplateFieldIds.includes(id));

      if (invalidFieldIds.length > 0) {
        throw new AppError(AppErrorCode.INVALID_BODY, {
          message: `The following field IDs do not exist in the template: ${invalidFieldIds.join(', ')}`,
        });
      }

      // Validate that all prefill fields have the correct type
      for (const prefillField of prefillFields) {
        const templateField = finalRecipients
          .flatMap((recipient) => recipient.fields)
          .find((field) => field.id === prefillField.id);

        if (!templateField) {
          // This should never happen due to the previous validation, but just in case
          throw new AppError(AppErrorCode.INVALID_BODY, {
            message: `Field with ID ${prefillField.id} not found in the template`,
          });
        }

        // NAME and EMAIL fields are represented as text prefill payloads by the
        // public API SDKs. Keep the template field type intact while accepting
        // the SDK-compatible payload shape.
        const expectedType =
          templateField.type === FieldType.NAME || templateField.type === FieldType.EMAIL
            ? 'text'
            : templateField.type.toLowerCase();
        const actualType = prefillField.type;

        if (expectedType !== actualType) {
          throw new AppError(AppErrorCode.INVALID_BODY, {
            message: `Field type mismatch for field ${prefillField.id}: expected ${expectedType}, got ${actualType}`,
          });
        }
      }
    }

    if (richTextSigningAreaFieldIds?.length) {
      const allTemplateFields = finalRecipients.flatMap((r) => r.fields);

      for (const fieldId of richTextSigningAreaFieldIds) {
        const templateField = allTemplateFields.find((f) => f.id === fieldId);
        if (!templateField) {
          throw new AppError(AppErrorCode.INVALID_BODY, {
            message: `Field with ID ${fieldId} does not exist in the template`,
          });
        }
        if (templateField.type !== FieldType.SIGNATURE) {
          throw new AppError(AppErrorCode.INVALID_BODY, {
            message: `Field ${fieldId} must be a SIGNATURE type to be used as rich text signing area`,
          });
        }
      }
    }

    Object.values(finalRecipients).forEach(({ token, fields }) => {
      const recipient = envelope.recipients.find((recipient) => recipient.token === token);

      if (!recipient) {
        throw new Error('Recipient not found.');
      }

      fieldsToCreate = fieldsToCreate.concat(
        fields.map((field) => {
          const prefillField = prefillFields?.find((value) => value.id === field.id);

          const isRichTextSigningArea =
            field.type === FieldType.SIGNATURE && richTextSigningAreaFieldIds?.includes(field.id);

          let fieldMeta = field.fieldMeta;
          if (isRichTextSigningArea) {
            const baseMeta =
              typeof field.fieldMeta === 'object' && field.fieldMeta !== null
                ? (field.fieldMeta as Record<string, unknown>)
                : {};
            fieldMeta = ZSignatureFieldMeta.parse({
              ...baseMeta,
              type: 'signature',
              richTextSigningArea: true,
            }) as typeof field.fieldMeta;
          }

          const payload: FieldToCreatePayload = {
            envelopeItemId: oldEnvelopeItemToNewEnvelopeItemIdMap[field.envelopeItemId],
            envelopeId: envelope.id,
            recipientId: recipient.id,
            type: field.type,
            page: field.page,
            positionX: field.positionX,
            positionY: field.positionY,
            width: field.width,
            height: field.height,
            customText: '',
            inserted: false,
            fieldMeta: fieldMeta != null ? (fieldMeta as Prisma.JsonValue) : null,
          };

          if (prefillField) {
            match(prefillField)
              .with({ type: 'date' }, (selector) => {
                if (!selector.value) {
                  throw new AppError(AppErrorCode.INVALID_BODY, {
                    message: `Date value is required for field ${field.id}`,
                  });
                }

                const date = new Date(selector.value);

                if (isNaN(date.getTime())) {
                  throw new AppError(AppErrorCode.INVALID_BODY, {
                    message: `Invalid date value for field ${field.id}: ${selector.value}`,
                  });
                }

                payload.customText = DateTime.fromJSDate(date).toFormat(
                  documentMeta.dateFormat ?? DEFAULT_DOCUMENT_DATE_FORMAT,
                );

                payload.inserted = true;
                payload.displayValueForRichText = payload.customText;
              })
              .otherwise((selector) => {
                if (selector.type === 'text' && (field.type === FieldType.NAME || field.type === FieldType.EMAIL)) {
                  if (typeof selector.value !== 'string') {
                    throw new AppError(AppErrorCode.INVALID_BODY, {
                      message: `Invalid value for ${field.type} field ${field.id}: expected string, got ${typeof selector.value}`,
                    });
                  }

                  payload.customText = selector.value;
                  payload.inserted = true;
                  payload.displayValueForRichText = selector.value;
                  return;
                }

                payload.fieldMeta = getUpdatedFieldMeta(field, selector);
                const updatedMeta = payload.fieldMeta;
                if (updatedMeta && typeof updatedMeta === 'object') {
                  const meta = updatedMeta as Record<string, unknown>;
                  if (selector.type === 'text' && typeof meta.text === 'string') {
                    payload.customText = meta.text;
                    payload.inserted = true;
                    payload.displayValueForRichText = meta.text;
                  } else if (selector.type === 'number' && typeof meta.value === 'string') {
                    payload.customText = meta.value;
                    payload.inserted = true;
                    payload.displayValueForRichText = meta.value;
                  } else if (selector.type === 'dropdown' && typeof meta.defaultValue === 'string') {
                    payload.customText = meta.defaultValue;
                    payload.inserted = true;
                    payload.displayValueForRichText = meta.defaultValue;
                  } else if (selector.type === 'radio' && Array.isArray(meta.values)) {
                    const idx = meta.values.findIndex((v: { checked?: boolean }) => v?.checked === true);
                    if (idx >= 0) {
                      const checkedOption = meta.values[idx] as { value?: string };
                      payload.customText = toRadioCustomText(idx);
                      payload.inserted = true;
                      payload.displayValueForRichText =
                        typeof checkedOption?.value === 'string' ? checkedOption.value : '';
                    }
                  } else if (selector.type === 'checkbox' && Array.isArray(meta.values)) {
                    const indices = meta.values
                      .map((v: { checked?: boolean }, i: number) => (v?.checked ? i : -1))
                      .filter((i) => i >= 0);
                    if (indices.length > 0) {
                      const checkedValues = meta.values
                        .filter((v: { checked?: boolean }) => v?.checked)
                        .map((v: { value?: string }) => (typeof v?.value === 'string' ? v.value : ''))
                        .filter(Boolean)
                        .join(', ');
                      payload.customText = toCheckboxCustomText(indices);
                      payload.inserted = true;
                      payload.displayValueForRichText = checkedValues;
                    }
                  }
                }
              });
          }

          templateFieldIds.push(field.id);
          return payload;
        }),
      );
    });

    const oldFieldIdToDisplayValueMap: Record<number, string> = {};
    fieldsToCreate.forEach((payload, index) => {
      const oldId = templateFieldIds[index];
      const displayValue = payload.displayValueForRichText;
      if (oldId !== undefined && displayValue !== undefined) {
        oldFieldIdToDisplayValueMap[oldId] = displayValue;
      }
    });

    const createdFields = await tx.field.createManyAndReturn({
      data: fieldsToCreate.map((field) => {
        const { displayValueForRichText: _, ...fieldData } = field;
        return {
          ...fieldData,
          fieldMeta: field.fieldMeta ? ZFieldMetaSchema.parse(field.fieldMeta) : undefined,
        };
      }),
    });

    const oldFieldIdToNewFieldIdMap: Record<number, number> = {};
    fieldsToCreate.forEach((payload, index) => {
      const oldId = templateFieldIds[index];
      const created = createdFields.find(
        (c) =>
          c.envelopeItemId === payload.envelopeItemId &&
          c.recipientId === payload.recipientId &&
          c.page === payload.page &&
          c.positionX.toString() === payload.positionX.toString() &&
          c.positionY.toString() === payload.positionY.toString(),
      );
      if (oldId !== undefined && created) {
        oldFieldIdToNewFieldIdMap[oldId] = created.id;
      }
    });

    const processRichTextPlaceholders = (content: string | null): string | null => {
      if (!content) {
        return content;
      }
      return content.replace(/\{\{field:(\d+)(?::(\d+))?\}\}/g, (_, oldId, optionIndex) => {
        const oldIdNum = Number(oldId);
        const displayValue = oldFieldIdToDisplayValueMap[oldIdNum];
        if (displayValue !== undefined) {
          return displayValue;
        }
        const newId = oldFieldIdToNewFieldIdMap[oldIdNum];
        const idToUse = newId !== undefined ? newId : oldIdNum;
        return optionIndex !== undefined ? `{{field:${idToUse}:${optionIndex}}}` : `{{field:${idToUse}}}`;
      });
    };

    const createdEnvelopeItems = await tx.envelopeItem.findMany({
      where: { envelopeId: envelope.id },
      select: { id: true },
    });
    for (const templateItem of template.envelopeItems) {
      const newEnvelopeItemId = oldEnvelopeItemToNewEnvelopeItemIdMap[templateItem.id];
      const createdItem = newEnvelopeItemId ? createdEnvelopeItems.find((c) => c.id === newEnvelopeItemId) : undefined;
      if (templateItem?.richTextContent && createdItem) {
        const processed = processRichTextPlaceholders(templateItem.richTextContent);
        if (processed !== templateItem.richTextContent) {
          await tx.envelopeItem.update({
            where: { id: createdItem.id },
            data: { richTextContent: processed },
          });
        }
      }
    }

    await tx.documentAuditLog.create({
      data: createDocumentAuditLogData({
        type: DOCUMENT_AUDIT_LOG_TYPE.DOCUMENT_CREATED,
        envelopeId: envelope.id,
        metadata: requestMetadata,
        data: {
          title: envelope.title,
          source: {
            type: DocumentSource.TEMPLATE,
            templateId: legacyTemplateId,
          },
        },
      }),
    });

    const templateAttachments = await tx.envelopeAttachment.findMany({
      where: {
        envelopeId: template.id,
      },
    });

    const attachmentsToCreate = [
      ...templateAttachments.map((attachment) => ({
        envelopeId: envelope.id,
        type: attachment.type,
        label: attachment.label,
        data: attachment.data,
      })),
      ...(attachments || []).map((attachment) => ({
        envelopeId: envelope.id,
        type: attachment.type || 'link',
        label: attachment.label,
        data: attachment.data,
      })),
    ];

    if (attachmentsToCreate.length > 0) {
      await tx.envelopeAttachment.createMany({
        data: attachmentsToCreate,
      });
    }

    const createdEnvelope = await tx.envelope.findFirst({
      where: {
        id: envelope.id,
      },
      include: {
        documentMeta: true,
        recipients: true,
      },
    });

    if (!createdEnvelope) {
      throw new Error('Document not found');
    }

    await triggerWebhook({
      event: WebhookTriggerEvents.DOCUMENT_CREATED,
      data: ZWebhookDocumentSchema.parse(mapEnvelopeToWebhookDocumentPayload(createdEnvelope)),
      userId,
      teamId,
    });

    return { ...envelope, envelopeItems: createdEnvelopeItems };
  };

  return await prisma.$transaction(createEnvelope, envelopeId ? { timeout: 30_000 } : undefined);
};
