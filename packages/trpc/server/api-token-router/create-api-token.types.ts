import { z } from 'zod';

import { API_TOKEN_EXPIRATIONS } from '@documenso/lib/constants/api-token-expiration';

export const ZCreateApiTokenRequestSchema = z.object({
  teamId: z.number(),
  tokenName: z.string().min(3, { message: 'The token name should be 3 characters or longer' }),
  expirationDate: z.enum(API_TOKEN_EXPIRATIONS),
});

export const ZCreateApiTokenResponseSchema = z.object({
  id: z.number(),
  token: z.string(),
});
