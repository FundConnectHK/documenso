import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getEmailContext } from './get-email-context';
import { assertSigningDistribution, assertSigningMail } from './signing-mail-policy';

const mocks = vi.hoisted(() => ({ warn: vi.fn(), team: vi.fn() }));
vi.mock('../../utils/logger', () => ({ logger: { warn: mocks.warn } }));
vi.mock('@documenso/prisma', () => ({ prisma: { team: { findFirst: mocks.team } } }));
vi.mock('../../constants/email', () => ({
  DOCUMENSO_INTERNAL_EMAIL: { name: 'Signing', address: 'signing@example.test' },
}));
vi.mock('../../utils/teams', () => ({
  extractDerivedTeamSettings: () => ({ emailReplyTo: 'unapproved@example.test' }),
}));
vi.mock('../../utils/team-global-settings-to-branding', () => ({
  teamGlobalSettingsToBranding: () => ({}),
}));

describe('signing mail sender policy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('NEXT_PRIVATE_SIGNING_MAIL_SENDERS', '{"54":[17,18],"55":[29]}');
    vi.stubEnv('NEXT_PRIVATE_SIGNING_MAIL_MODE', 'strict');
    mocks.team.mockResolvedValue({
      organisation: { organisationClaim: { flags: { emailDomains: false } } },
    });
  });
  afterEach(() => vi.unstubAllEnvs());

  it('enforces a configured sender list when no mode is set', () => {
    vi.stubEnv('NEXT_PRIVATE_SIGNING_MAIL_MODE', undefined);
    expect(assertSigningMail({ type: 'invitation', teamId: 54, userId: 17 })).toEqual({
      strict: true,
    });
    expect(() => assertSigningMail({ type: 'invitation', teamId: 54, userId: 29 })).toThrow();
    expect(() => assertSigningMail({ type: 'team', teamId: 99 })).toThrow();
  });

  it('allows invitations, handoff and team mail without any sender configuration', async () => {
    vi.stubEnv('NEXT_PRIVATE_SIGNING_MAIL_MODE', undefined);
    vi.stubEnv('NEXT_PRIVATE_SIGNING_MAIL_SENDERS', undefined);
    expect(() =>
      assertSigningDistribution({ teamId: 99, senderId: 17, handoffOwnerId: 29 }),
    ).not.toThrow();
    const context = await getEmailContext({
      emailType: 'RECIPIENT',
      source: { type: 'team', teamId: 99 },
      meta: { emailId: 'some-other-sender', emailReplyTo: 'custom@example.test' },
    });
    expect(context.senderEmail.address).toBe('signing@example.test');
    expect(context.replyToEmail).toBeUndefined();
    expect(mocks.warn).not.toHaveBeenCalled();
  });

  it('binds authorised senders to the exact team', () => {
    expect(assertSigningMail({ type: 'invitation', teamId: 54, userId: 17 })).toEqual({
      strict: true,
    });
    expect(() => assertSigningMail({ type: 'invitation', teamId: 54, userId: 29 })).toThrow();
    expect(() => assertSigningMail({ type: 'invitation', teamId: 56, userId: 17 })).toThrow();
  });

  it('checks the sender and the sequential handoff owner separately before distribution', () => {
    const allowed = { teamId: 54, senderId: 17, handoffOwnerId: 18 };
    expect(() => assertSigningDistribution(allowed)).not.toThrow();
    expect(() => assertSigningDistribution({ ...allowed, senderId: 29 })).toThrow();
    expect(() => assertSigningDistribution({ ...allowed, handoffOwnerId: 29 })).toThrow();
    expect(() => assertSigningDistribution({ teamId: 54, handoffOwnerId: 29 })).toThrow();
    expect(() => assertSigningDistribution({ teamId: 91 })).not.toThrow();
  });

  it('applies the configured system sender and ignores document reply-to overrides', async () => {
    const context = await getEmailContext({
      emailType: 'RECIPIENT',
      source: { type: 'team', teamId: 54 },
      meta: { emailId: 'some-other-sender', emailReplyTo: 'custom@example.test' },
    });
    expect(context.senderEmail.address).toBe('signing@example.test');
    expect(context.replyToEmail).toBeUndefined();
  });

  it('does not apply signing restrictions to internal account mail', async () => {
    const source = { type: 'team', teamId: 91 } as const;
    await expect(
      getEmailContext({ emailType: 'RECIPIENT', source, meta: null }),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(getEmailContext({ emailType: 'INTERNAL', source })).resolves.toMatchObject({
      senderEmail: { address: 'signing@example.test' },
    });
  });

  it('supports impact assessment without blocking existing teams', () => {
    vi.stubEnv('NEXT_PRIVATE_SIGNING_MAIL_MODE', 'audit');
    expect(assertSigningMail({ type: 'team', teamId: 99 })).toEqual({ strict: false });
    expect(mocks.warn).toHaveBeenCalledWith(
      expect.objectContaining({ teamId: 99, enforced: false }),
    );
  });

  it.each([undefined, '', '[]', '{}', 'not-json', '{"54":[]}', '{"54":[0]}', '{"54":["17"]}'])(
    'rejects an invalid strict sender policy %s',
    (config) => {
      vi.stubEnv('NEXT_PRIVATE_SIGNING_MAIL_SENDERS', config);
      expect(() => assertSigningMail({ type: 'team', teamId: 54 })).toThrow(
        'Invalid signing mail policy',
      );
    },
  );
});
