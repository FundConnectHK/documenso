import { AppError, AppErrorCode } from '@documenso/lib/errors/app-error';
import { deleteDocument } from '@documenso/lib/server-only/document/delete-document';

import { ZGenericSuccessResponse } from '../schema';
import { authenticatedProcedure } from '../trpc';
import {
  ZDeleteUnissuedDraftRequestSchema,
  ZDeleteUnissuedDraftResponseSchema,
  deleteUnissuedDraftMeta,
} from './delete-unissued-draft.types';

export const deleteUnissuedDraftRoute = authenticatedProcedure
  .meta(deleteUnissuedDraftMeta)
  .input(ZDeleteUnissuedDraftRequestSchema)
  .output(ZDeleteUnissuedDraftResponseSchema)
  .mutation(async ({ input, ctx }) => {
    const { documentId } = input;
    const { teamId } = ctx;

    try {
      await deleteDocument({
        id: { type: 'documentId', id: documentId },
        userId: ctx.user.id,
        teamId,
        requestMetadata: ctx.metadata,
        onlyIfUnissuedDraft: true,
      });
    } catch (error) {
      // A retry after a lost deletion response may encounter an absent document.
      if (
        !(
          error instanceof AppError &&
          error.code === AppErrorCode.NOT_FOUND &&
          error.message === 'Document not found'
        )
      ) {
        throw error;
      }
    }

    return ZGenericSuccessResponse;
  });
