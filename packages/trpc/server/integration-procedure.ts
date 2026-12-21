import { assertIntegrationSession } from '@documenso/lib/server-only/security/integration-session';

import { authenticatedProcedure } from './trpc';

export const integrationProcedure = authenticatedProcedure.use(async ({ ctx, next }) => {
  await assertIntegrationSession(ctx);
  return next();
});
