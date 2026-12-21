import { describe, expect, it } from 'vitest';

import { langCookie, resolveRequestLanguage } from './lang-cookie.server';

const requestFor = async (path: string, preference?: string) => {
  const headers = new Headers({ 'Accept-Language': 'en-US,en;q=0.9' });

  if (preference) {
    headers.set('Cookie', (await langCookie.serialize(preference)).split(';')[0]);
  }

  return new Request('http://localhost' + path, { headers });
};

describe('request language', () => {
  it.each(['/sign/example', '/sign/example/complete'])(
    'keeps the initial render and page language in Chinese on %s',
    async (path) => {
      for (const preference of [undefined, 'en', 'fr']) {
        expect(await resolveRequestLanguage(await requestFor(path, preference))).toEqual({
          lang: 'zh',
          isSigningPage: true,
        });
      }
    },
  );

  it('keeps a workspace preference independent of concurrent signing requests', async () => {
    const workspace = await requestFor('/documents?next=/sign/example', 'fr');
    const signing = await requestFor('/sign/example', 'fr');

    expect(
      await Promise.all([resolveRequestLanguage(workspace), resolveRequestLanguage(signing)]),
    ).toEqual([
      { lang: 'fr', isSigningPage: false },
      { lang: 'zh', isSigningPage: true },
    ]);
  });

  it.each([undefined, 'invalid'])('falls back to the browser language for %s', async (value) => {
    expect(await resolveRequestLanguage(await requestFor('/signin', value))).toEqual({
      lang: 'en',
      isSigningPage: false,
    });
  });
});
