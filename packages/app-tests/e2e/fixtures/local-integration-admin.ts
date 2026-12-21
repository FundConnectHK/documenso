import { NEXT_PUBLIC_WEBAPP_URL } from '@documenso/lib/constants/app';
import { getDatabaseUrl } from '@documenso/prisma/helper';

export const assertLocalEditorFixture = () => {
  const app = URL.parse(NEXT_PUBLIC_WEBAPP_URL());
  const db = URL.parse(getDatabaseUrl() ?? '');
  const hosts = ['localhost', '127.0.0.1', '[::1]'];

  if (
    process.env.NODE_ENV === 'production' ||
    !app ||
    !['http:', 'https:'].includes(app.protocol) ||
    !hosts.includes(app.hostname) ||
    !db ||
    !['postgres:', 'postgresql:'].includes(db.protocol) ||
    !hosts.includes(db.hostname) ||
    [...db.searchParams.keys()].some((key) => /^host/i.test(key))
  ) {
    throw new Error(
      'Embedded editor fixtures require a local test server and local test database.',
    );
  }
};
