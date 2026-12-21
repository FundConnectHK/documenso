import { AppError, AppErrorCode } from '@documenso/lib/errors/app-error';
import { getEnvelopeWhereInput } from '@documenso/lib/server-only/envelope/get-envelope-by-id';
import {
  canEnvelopeItemsBeModified,
  getEnvelopeItemPermissions,
} from '@documenso/lib/utils/envelope';
import { sanitizeRichText } from '@documenso/lib/utils/rich-text';
import { prisma } from '@documenso/prisma';

import { authenticatedProcedure } from '../trpc';
import {
  ZUpdateEnvelopeItemsRequestSchema,
  ZUpdateEnvelopeItemsResponseSchema,
  updateEnvelopeItemsMeta,
} from './update-envelope-items.types';

export const updateEnvelopeItemsRoute = authenticatedProcedure
  .meta(updateEnvelopeItemsMeta)
  .input(ZUpdateEnvelopeItemsRequestSchema)
  .output(ZUpdateEnvelopeItemsResponseSchema)
  .mutation(async ({ input, ctx }) => {
    const { user, teamId } = ctx;
    const { envelopeId, data } = input;

    ctx.logger.info({
      input: {
        envelopeId,
      },
    });

    const { envelopeWhereInput } = await getEnvelopeWhereInput({
      id: {
        type: 'envelopeId',
        id: envelopeId,
      },
      type: null,
      userId: user.id,
      teamId,
    });

    const envelope = await prisma.envelope.findUnique({
      where: envelopeWhereInput,
      include: {
        recipients: true,
        envelopeItems: true,
      },
    });

    if (!envelope) {
      throw new AppError(AppErrorCode.NOT_FOUND, {
        message: 'Envelope not found',
      });
    }

    if (data.length === 0) {
      throw new AppError(AppErrorCode.INVALID_BODY, {
        message: 'Envelope items are required',
      });
    }

    const envelopeItemPermissions = getEnvelopeItemPermissions(envelope, envelope.recipients);

    const isSigningViewModeOnlyUpdate = data.every(
      (item) =>
        item.order === undefined &&
        item.title === undefined &&
        item.richTextContent === undefined &&
        item.richTextSignatureFieldId === undefined &&
        item.signingViewMode !== undefined,
    );

    if (isSigningViewModeOnlyUpdate) {
      if (!envelopeItemPermissions.canSigningViewModeBeChanged) {
        throw new AppError(AppErrorCode.INVALID_REQUEST, {
          message: 'Signing view mode is not editable',
        });
      }
    } else if (!canEnvelopeItemsBeModified(envelope, envelope.recipients)) {
      throw new AppError(AppErrorCode.INVALID_REQUEST, {
        message: 'Envelope item is not editable',
      });
    }

    const itemsById = new Map(envelope.envelopeItems.map((item) => [item.id, item]));
    const itemsBelongToEnvelope = data.every(({ envelopeItemId }) => itemsById.has(envelopeItemId));

    if (!itemsBelongToEnvelope) {
      throw new AppError(AppErrorCode.INVALID_REQUEST, {
        message: 'One or more envelope items to update do not exist',
      });
    }

    const updatedEnvelopeItems = await Promise.all(
      data.map(
        async ({
          envelopeItemId,
          order,
          title,
          richTextContent,
          richTextSignatureFieldId,
          signingViewMode,
        }) => {
          const updateData: {
            order?: number;
            title?: string;
            richTextContent?: string | null;
            richTextSignatureFieldId?: number | null;
            signingViewMode?: typeof signingViewMode;
          } = {};

          if (order !== undefined) {
            updateData.order = order;
          }

          if (title !== undefined) {
            updateData.title = title;
          }

          // Reordering or editing a different item can submit an unchanged contract.
          if (
            richTextContent !== undefined &&
            richTextContent !== itemsById.get(envelopeItemId)?.richTextContent
          ) {
            updateData.richTextContent = sanitizeRichText(richTextContent) || null;
          }

          if (richTextSignatureFieldId !== undefined) {
            if (richTextSignatureFieldId !== null) {
              const field = await prisma.field.findFirst({
                where: {
                  id: richTextSignatureFieldId,
                  envelopeItemId,
                  envelopeId: envelope.id,
                  type: 'SIGNATURE',
                },
              });
              if (!field) {
                throw new AppError(AppErrorCode.INVALID_BODY, {
                  message: 'Signature field not found or does not belong to this envelope item',
                });
              }
            }
            updateData.richTextSignatureFieldId = richTextSignatureFieldId;
          }

          if (signingViewMode !== undefined) {
            updateData.signingViewMode = signingViewMode;
          }

          return prisma.envelopeItem.update({
            where: {
              envelopeId: envelope.id,
              id: envelopeItemId,
            },
            data: updateData,
            select: {
              id: true,
              order: true,
              title: true,
              envelopeId: true,
              richTextContent: true,
              richTextSignatureFieldId: true,
              signingViewMode: true,
            },
          });
        },
      ),
    );

    // Todo: Envelope [AUDIT_LOGS]

    return {
      data: updatedEnvelopeItems,
    };
  });
