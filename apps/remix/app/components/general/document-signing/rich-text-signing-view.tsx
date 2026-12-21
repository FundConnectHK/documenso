import { useCallback, useMemo, useState } from 'react';

import { Trans, useLingui } from '@lingui/react/macro';
import { FieldType, RecipientRole } from '@prisma/client';
import { Loader2, PenLineIcon } from 'lucide-react';

import type { TFieldSignature, TFullFieldSchema } from '@documenso/lib/types/field';
import { renderRichText } from '@documenso/lib/utils/render-rich-text';
import { FRIENDLY_FIELD_TYPE } from '@documenso/ui/primitives/document-flow/types';
import { useToast } from '@documenso/ui/primitives/use-toast';

import { handleSignatureFieldClick } from '~/utils/field-signing/signature-field';

import { useRequiredDocumentSigningAuthContext } from './document-signing-auth-provider';
import { useRequiredEnvelopeSigningContext } from './envelope-signing-provider';
import { InsertedSignature, type RichTextSignature } from './rich-text-signature';

/**
 * Prisma `FieldType` enum declaration order — matches serialized numeric indices
 * when loader/transformer exposes enum as a number instead of a string label.
 */
const FIELD_TYPE_ENUM_ORDER: readonly FieldType[] = [
  FieldType.SIGNATURE,
  FieldType.FREE_SIGNATURE,
  FieldType.INITIALS,
  FieldType.NAME,
  FieldType.EMAIL,
  FieldType.DATE,
  FieldType.TEXT,
  FieldType.NUMBER,
  FieldType.RADIO,
  FieldType.CHECKBOX,
  FieldType.DROPDOWN,
] as const;

const coerceFieldType = (type: unknown): FieldType | undefined => {
  if (typeof type === 'string') {
    return FIELD_TYPE_ENUM_ORDER.find((value) => value === type);
  }

  if (typeof type === 'number' && Number.isInteger(type)) {
    return FIELD_TYPE_ENUM_ORDER[type];
  }

  return undefined;
};

type FieldWithSignature = TFullFieldSchema & {
  recipientId: number;
  secondaryId?: string;
  signature?: RichTextSignature | null;
};

export type RichTextSigningViewProps = {
  richTextContent: string;
  envelopeItemId: string;
};

const fieldPlaceholder = (label: string) => (
  <span className="my-0 inline rounded border border-dashed px-1 align-middle text-xs text-muted-foreground">
    [{label}]
  </span>
);

const checkboxGlyph = (checked: boolean, key?: number) => (
  <span
    key={key}
    className="my-0 inline align-middle text-base text-muted-foreground"
    title={checked ? 'Checked' : 'Unchecked'}
  >
    {checked ? '☑' : '☐'}
  </span>
);

type InlineFieldProps = {
  field: FieldWithSignature;
  optionIndex?: number;
  fieldLabel: string;
  canSign: boolean;
  isSigning: boolean;
  signLabel: string;
  onSign: () => void;
};

const InlineField = ({
  field,
  optionIndex,
  fieldLabel,
  canSign,
  isSigning,
  signLabel,
  onSign,
}: InlineFieldProps) => {
  const fieldType = coerceFieldType(field.type);

  if (fieldType === FieldType.CHECKBOX) {
    const values = field.fieldMeta?.type === 'checkbox' ? (field.fieldMeta.values ?? []) : [];

    if (optionIndex !== undefined) {
      return checkboxGlyph(Boolean(values[optionIndex]?.checked));
    }

    return values.length > 0
      ? values.map((option, index) => checkboxGlyph(Boolean(option.checked), index))
      : fieldPlaceholder(fieldLabel);
  }

  if (fieldType === FieldType.SIGNATURE || fieldType === FieldType.FREE_SIGNATURE) {
    if (field.inserted) {
      return <InsertedSignature signature={field.signature} />;
    }

    if (!canSign) {
      return fieldPlaceholder('Signature');
    }

    return (
      <button
        type="button"
        data-rich-text-sign-field={field.id}
        className="my-0 inline-flex min-h-[28px] min-w-[72px] cursor-pointer items-center justify-center gap-1 rounded border border-dashed border-border bg-muted/30 px-2 py-0.5 align-middle text-xs hover:bg-muted/50"
        disabled={isSigning}
        onClick={(event) => {
          event.preventDefault();
          onSign();
        }}
      >
        {isSigning ? <Loader2 className="h-3 w-3 animate-spin" /> : <>✎ {signLabel}</>}
      </button>
    );
  }

  if (field.inserted && field.customText) {
    return (
      <span className="my-0 inline rounded bg-muted/30 px-1 py-0.5 align-middle text-sm">
        {field.customText}
      </span>
    );
  }

  return fieldPlaceholder(field.fieldMeta?.label?.trim() || field.customText?.trim() || fieldLabel);
};

export const RichTextSigningView = ({
  richTextContent,
  envelopeItemId,
}: RichTextSigningViewProps) => {
  const { t } = useLingui();
  const { toast } = useToast();
  const [signingFieldId, setSigningFieldId] = useState<number | null>(null);

  const { executeActionAuthProcedure } = useRequiredDocumentSigningAuthContext();

  const {
    envelopeData,
    recipient,
    recipientFields,
    selectedAssistantRecipientFields,
    signField: signFieldInternal,
    setSignature,
  } = useRequiredEnvelopeSigningContext();

  const { envelope } = envelopeData;

  const allFieldsForItem = useMemo(() => {
    return envelope.recipients
      .flatMap((envelopeRecipient) => envelopeRecipient.fields)
      .filter((field) => field.envelopeItemId === envelopeItemId) as FieldWithSignature[];
  }, [envelope.recipients, envelopeItemId]);

  const recipientFieldsForItem = useMemo(() => {
    const fields =
      recipient.role === RecipientRole.ASSISTANT
        ? selectedAssistantRecipientFields.filter((f) => f.envelopeItemId === envelopeItemId)
        : recipientFields.filter((f) => f.envelopeItemId === envelopeItemId);
    return fields as FieldWithSignature[];
  }, [recipient.role, envelopeItemId, recipientFields, selectedAssistantRecipientFields]);

  const canSignField = useCallback(
    (field: FieldWithSignature) => {
      if (recipient.role === RecipientRole.ASSISTANT) {
        return selectedAssistantRecipientFields.some((f) => f.id === field.id);
      }

      return field.recipientId === recipient.id;
    },
    [recipient.role, recipient.id, selectedAssistantRecipientFields],
  );

  const allSignatureFields = recipientFieldsForItem.filter(
    (field): field is FieldWithSignature & TFieldSignature => field.type === FieldType.SIGNATURE,
  );
  const signatureFields = (() => {
    const withRichTextSigningArea = allSignatureFields.filter(
      (field) => field.fieldMeta?.richTextSigningArea === true,
    );
    return withRichTextSigningArea.length > 0 ? withRichTextSigningArea : allSignatureFields;
  })();

  const signField = async (
    fieldId: number,
    payload: { type: 'SIGNATURE'; value: string | null },
    authOptions?: Parameters<typeof signFieldInternal>[2],
  ) => {
    const { inserted } = await signFieldInternal(fieldId, payload, authOptions);
    if (inserted && payload.value) {
      setSignature(payload.value);
    }
  };

  const handleSignClick = async (field: TFieldSignature) => {
    setSigningFieldId(field.id);
    try {
      const payload = await handleSignatureFieldClick({
        field,
        typedSignatureEnabled: envelope.documentMeta?.typedSignatureEnabled ?? true,
        uploadSignatureEnabled: envelope.documentMeta?.uploadSignatureEnabled ?? true,
        drawSignatureEnabled: envelope.documentMeta?.drawSignatureEnabled ?? true,
      });

      if (!payload) {
        return;
      }

      if (payload.value) {
        await executeActionAuthProcedure({
          onReauthFormSubmit: async (authOptions) => {
            await signField(field.id, payload, authOptions);
          },
          actionTarget: field.type,
        });
      } else {
        await signField(field.id, payload);
      }
    } catch (err) {
      console.error(err);
      toast({
        title: t`Error`,
        description: t`An error occurred while signing the field.`,
        variant: 'destructive',
      });
    } finally {
      setSigningFieldId(null);
    }
  };

  const signLabel = t`Sign`;

  const fieldsById = useMemo(() => {
    const lookup = new Map<string, FieldWithSignature>();

    for (const field of allFieldsForItem) {
      lookup.set(String(field.id), field);

      if (field.secondaryId) {
        lookup.set(field.secondaryId, field);
      }
    }

    return lookup;
  }, [allFieldsForItem]);

  const inlineFieldIds = new Set<number>();
  const content = renderRichText(richTextContent, ({ id, optionIndex }) => {
    const field = fieldsById.get(id);

    if (!field) {
      return fieldPlaceholder(`field:${id}`);
    }

    inlineFieldIds.add(field.id);
    const fieldType = coerceFieldType(field.type);

    return (
      <InlineField
        field={field}
        optionIndex={optionIndex}
        fieldLabel={fieldType ? t(FRIENDLY_FIELD_TYPE[fieldType]) : id}
        canSign={canSignField(field)}
        isSigning={signingFieldId === field.id}
        signLabel={signLabel}
        onSign={() => {
          if (field.type === FieldType.SIGNATURE) {
            void handleSignClick(field);
          }
        }}
      />
    );
  });
  const signatureFieldsNeedingBar = signatureFields.filter(
    (field) => !inlineFieldIds.has(field.id),
  );

  return (
    <div className="flex w-full max-w-3xl flex-col pb-32 lg:pb-0">
      <div className="max-w-none rounded-lg border border-border bg-background p-6 text-foreground [&_blockquote]:border-l-4 [&_blockquote]:border-muted [&_blockquote]:pl-4 [&_blockquote]:italic [&_blockquote]:text-muted-foreground [&_ol]:list-decimal [&_ol]:pl-6 [&_p]:mb-2 [&_table]:w-full [&_table]:border-collapse [&_td]:border [&_td]:border-input [&_td]:px-3 [&_td]:py-2 [&_th]:border [&_th]:border-input [&_th]:bg-muted/50 [&_th]:px-3 [&_th]:py-2 [&_th]:text-left [&_th]:font-medium [&_tr]:border-b [&_tr]:border-input [&_u]:underline [&_ul]:list-disc [&_ul]:pl-6">
        {content}
      </div>

      {signatureFieldsNeedingBar.length > 0 && (
        <div className="mt-6 space-y-4">
          {signatureFieldsNeedingBar.map((field) => {
            const isFieldSigning = signingFieldId === field.id;
            return (
              <div
                key={field.id}
                className="relative flex min-h-[120px] flex-col rounded-lg border border-border bg-white p-4"
              >
                {isFieldSigning && (
                  <div className="absolute inset-0 z-10 flex items-center justify-center rounded-lg bg-background/80">
                    <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
                  </div>
                )}
                <div className="mb-2 text-xs text-muted-foreground">
                  {field.fieldMeta?.richTextSigningAreaLabel?.trim() ||
                    field.customText?.trim() ||
                    t`Signature`}
                </div>
                {field.inserted ? (
                  <InsertedSignature
                    signature={field.signature}
                    disabled={isFieldSigning}
                    onRemove={() => void handleSignClick(field)}
                  />
                ) : (
                  <button
                    type="button"
                    onClick={async () => handleSignClick(field)}
                    disabled={isFieldSigning}
                    className="flex h-24 w-full flex-col items-center justify-center gap-2 rounded-md border border-dashed border-border bg-white transition-colors hover:bg-muted/50 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {isFieldSigning ? (
                      <Loader2 className="h-6 w-6 animate-spin" />
                    ) : (
                      <PenLineIcon className="h-6 w-6" />
                    )}
                    <span className="text-xs">
                      <Trans>點擊此處簽名</Trans>
                    </span>
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
