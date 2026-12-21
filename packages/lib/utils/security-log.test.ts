import { pino } from 'pino';
import { describe, expect, it } from 'vitest';

import { safeLogPath, securityLogOptions } from './security-log';

describe('security log fields', () => {
  it.each([
    ['/sign/private-link/complete?email=user', '/sign/[redacted]/complete'],
    [
      '/api/files/token/private-link/envelopeItem/42',
      '/api/files/token/[redacted]/envelopeItem/42',
    ],
    ['/d/private-link?email=user', '/d/[redacted]'],
    ['/embed/direct/private-link', '/embed/direct/[redacted]'],
    ['/organisation/decline/private-link', '/organisation/decline/[redacted]'],
    ['/organisation/sso/confirmation/private-link', '/organisation/sso/confirmation/[redacted]'],
    ['/team/verify/email/private-link', '/team/verify/email/[redacted]'],
    ['/reset-password/private-link', '/reset-password/[redacted]'],
    ['/verify-email/private-link?token=secret', '/verify-email/[redacted]'],
    ['/api/trpc/document.complete?input=secret', '/api/trpc/document.complete'],
  ])('keeps the operation without the credential in %s', (input, output) => {
    expect(safeLogPath(input)).toBe(output);
  });

  it('retains identifiers and counters without printing secrets in nested objects or child loggers', () => {
    const messages: string[] = [];
    const log = pino(
      { ...securityLogOptions },
      {
        write: (line: string) => {
          messages.push(line);
        },
      },
    );
    const payload = {
      msg: 'Direct template /d/hidden-link or /embed/direct/hidden-link',
      path: '/embed/direct/hidden-link?token=hidden-value',
      userId: 17,
      apiTokenId: 3,
      count: 5,
      input: {
        recipients: [{ email: 'hidden@example.test', token: 'hidden-key' }],
        backupCode: 'hidden-code',
      },
      headers: { 'X-Documenso-Secret': 'hidden-secret' },
      err: new Error('hidden-error'),
      value: 'Bearer hidden-value',
    };
    log
      .child({ requestPath: safeLogPath('/d/hidden-link?token=hidden-value'), apiKey: 'hidden-key' })
      .info(payload);
    expect(messages).toHaveLength(1);
    expect(messages[0]).not.toContain('hidden');
    expect(JSON.parse(messages[0])).toMatchObject({ userId: 17, apiTokenId: 3, count: 5 });
    expect(payload.input.recipients[0].token).toBe('hidden-key');
  });
});
