import { z } from 'zod';

import { ZSuccessResponseSchema } from '../schema';
import type { TrpcRouteMeta } from '../trpc';

export const deleteUnissuedDraftMeta: TrpcRouteMeta = {
  openapi: {
    method: 'POST',
    path: '/document/delete-unissued-draft',
    summary: 'Atomically discard a draft that has never been issued for signing',
    tags: ['Document'],
  },
};

export const ZDeleteUnissuedDraftRequestSchema = z.object({
  documentId: z.number().int().positive(),
});

export const ZDeleteUnissuedDraftResponseSchema = ZSuccessResponseSchema;
