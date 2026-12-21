import type { LoggerOptions } from 'pino';

// Keep correlation IDs, route names and numeric counters. Drop free-form mail,
// credential and provider data before serialising structured log fields.
const sensitiveField =
  /^(?:authorization|proxyauthorization|cookie|setcookie|headers|xdocumensosecret|.*(?:token|password|secret|apikey|privatekey|encryptionkey|otp|totpcode|backupcode|verificationcode|passcode)|sessionid|email|recipientemail|documentdata|attachments?|payload|requestbody|responsebody|webhookurl|signedurl|url|signature|stack|cause|error|err|message|emailreplyto|recoverycode|recoverycodes|subject|body|html|text|accessauthoptions|authoptions|twofactorbackupcodes|twofactorsecret)$/i;

const redactPathTokens = (value: string) =>
  value.replace(
    /(\/(?:sign|d|embed\/direct|token|verify-email|reset-password|invite|claim|redeem|confirm-email|password-reset|access-token|organisation\/decline|organisation\/sso\/confirmation|team\/verify\/email)\/)[^\s/]+/gi,
    '$1[redacted]',
  );

export const safeLogPath = (path: string) => redactPathTokens(path.split(/[?#]/, 1)[0]);

const safeValue = (field: string, value: unknown, depth: number): unknown => {
  if (
    depth > 6 ||
    sensitiveField.test(field.replace(/[-_]/g, '')) ||
    value instanceof Error ||
    value instanceof Uint8Array
  ) {
    return '[redacted]';
  }

  if (typeof value === 'string') {
    if (field === 'requestPath' || field === 'path') {
      return safeLogPath(value);
    }
    if (/\b(?:Bearer\s+|api_[a-z0-9_-]{12,})/i.test(value)) {
      return '[redacted]';
    }
    return redactPathTokens(value);
  }

  if (Array.isArray(value)) {
    return value.map((item) => safeValue('', item, depth + 1));
  }

  if (value && typeof value === 'object' && !(value instanceof Date)) {
    return Object.fromEntries(
      Object.entries(value).map(([name, nested]) => [name, safeValue(name, nested, depth + 1)]),
    );
  }

  return value;
};

// Pino extracts an Error's message before formatters run, and child bindings
// are serialised separately. Sanitize arguments before handing them to Pino.
export const securityLogOptions: Pick<LoggerOptions, 'hooks' | 'redact'> = {
  redact: {
    paths: [
      'apiKey',
      'authorization',
      'cookie',
      'headers',
      'password',
      'token',
      'sessionToken',
      'secret',
      'signingToken',
      'accessToken',
      'apiToken',
      'webhookUrl',
      'email',
      'err',
      'error',
    ],
    censor: '[redacted]',
  },
  hooks: {
    logMethod(args, method) {
      Reflect.apply(
        method,
        this,
        args.map((arg) => safeValue('', arg, 0)),
      );
    },
  },
};
