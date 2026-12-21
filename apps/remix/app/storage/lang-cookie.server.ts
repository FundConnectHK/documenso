import { createCookie } from 'react-router';

import { type SupportedLanguageCodes, isValidLanguageCode } from '@documenso/lib/constants/i18n';
import { env } from '@documenso/lib/utils/env';
import { extractLocaleData } from '@documenso/lib/utils/i18n';

export const langCookie = createCookie('lang', {
  path: '/',
  maxAge: 60 * 60 * 24 * 365 * 2,
  httpOnly: true,
  secure: env('NODE_ENV') === 'production',
});

export const resolveRequestLanguage = async (
  request: Request,
): Promise<{ lang: SupportedLanguageCodes; isSigningPage: boolean }> => {
  if (new URL(request.url).pathname.includes('/sign/')) {
    return { lang: 'zh', isSigningPage: true };
  }

  const preference: unknown = await langCookie.parse(request.headers.get('cookie') ?? '');

  return {
    lang: isValidLanguageCode(preference)
      ? preference
      : extractLocaleData({ headers: request.headers }).lang,
    isSigningPage: false,
  };
};
