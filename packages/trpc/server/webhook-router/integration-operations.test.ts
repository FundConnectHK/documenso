import { WebhookTriggerEvents } from '@prisma/client';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApiToken } from '@documenso/lib/server-only/public-api/create-api-token';

import { apiTokenRouter } from '../api-token-router/router';
import type { TrpcContext } from '../context';
import { webhookRouter } from './router';

const mock = vi.hoisted(() => ({
  lookup: vi.fn(),
  session: vi.fn(),
  team: { findFirst: vi.fn() },
  apiToken: { create: vi.fn(), delete: vi.fn(), findMany: vi.fn() },
  webhook: {
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    findMany: vi.fn(),
    findFirst: vi.fn(),
    findFirstOrThrow: vi.fn(),
  },
  webhookCall: { findFirst: vi.fn(), findMany: vi.fn(), count: vi.fn() },
  enqueue: vi.fn(),
}));
vi.mock('@documenso/prisma', () => ({ prisma: mock }));
vi.mock('@documenso/lib/jobs/client', () => ({ jobs: { triggerJob: mock.enqueue } }));
vi.mock('@documenso/lib/server-only/security/integration-session', () => ({
  assertIntegrationSession: mock.session,
}));
vi.mock('@documenso/lib/utils/logger', () => ({ logger: { warn: vi.fn() } }));
vi.mock('node:dns/promises', () => ({
  lookup: mock.lookup,
}));

const actor = { teamId: 12, userId: 7 };
const url = 'https://receiver.example/hooks/12';
const event = WebhookTriggerEvents.DOCUMENT_COMPLETED;
const definition = { webhookUrl: url, secret: null, eventTriggers: [event], enabled: true };
const hook = { id: 'wh1', ...actor, ...definition, updatedAt: new Date() };
const tokenInput = { teamId: 12, tokenName: 'app', expirationDate: 'THREE_MONTHS' } as const;
const context = {
  req: new Request('https://example.invalid/'),
  res: new Response(),
  user: {
    id: 7,
    email: 'admin@example.invalid',
    name: 'Admin',
    emailVerified: new Date(),
    avatarImageId: null,
    twoFactorEnabled: true,
    roles: [],
    signature: null,
  },
  session: {
    id: 'session',
    userId: 7,
    createdAt: new Date(),
    updatedAt: new Date(),
    sessionToken: 'dummy',
    ipAddress: null,
    userAgent: null,
    expiresAt: new Date(Date.now() + 60_000),
  },
  teamId: 12,
  metadata: { requestMetadata: {}, source: 'app', auth: 'session' },
  logger: pino({ enabled: false }),
} satisfies TrpcContext;
const tokens = apiTokenRouter.createCaller(context);
const hooks = webhookRouter.createCaller(context);
const call = { webhookId: 'wh1', webhookCallId: 'log1' };

beforeEach(() => {
  vi.resetAllMocks();
  mock.lookup.mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
  vi.stubEnv('NEXT_PRIVATE_INTEGRATION_ADMIN_USER_IDS', '11, 7');
  vi.stubEnv('NEXT_PRIVATE_WEBHOOK_ALLOWED_URLS', JSON.stringify({ 12: [url] }));
  mock.session.mockResolvedValue(undefined);
  mock.team.findFirst.mockResolvedValue({ id: 12 });
  mock.apiToken.create.mockResolvedValue({ id: 81 });
  mock.webhook.findFirstOrThrow.mockResolvedValue(hook);
  mock.webhookCall.findFirst.mockResolvedValue({
    event,
    requestBody: { event, payload: { id: 20 } },
  });
});

afterEach(() => vi.unstubAllEnvs());

describe('interactive integration administration', () => {
  it('requires a recent MFA session before every sensitive read, write, test and replay', async () => {
    mock.session.mockRejectedValue(new Error('No MFA'));
    const operations = [
      async () => tokens.create(tokenInput),
      async () => tokens.delete({ teamId: 12, id: 9 }),
      async () => hooks.getTeamWebhooks(),
      async () => hooks.getWebhookById({ id: hook.id }),
      async () => hooks.calls.find({ webhookId: hook.id }),
      async () => hooks.calls.resend(call),
      async () => hooks.createWebhook(definition),
      async () => hooks.editWebhook({ ...definition, id: hook.id }),
      async () => hooks.deleteWebhook({ id: hook.id }),
      async () => hooks.testWebhook({ id: hook.id, event }),
    ];
    for (const operation of operations) {
      await expect(operation()).rejects.toThrow('No MFA');
    }
    expect(mock.session).toHaveBeenCalledTimes(operations.length);
    expect(mock.session).toHaveBeenCalledWith(
      expect.objectContaining({ req: context.req, session: context.session }),
    );
    expect(mock.team.findFirst).not.toHaveBeenCalled();
    expect(mock.enqueue).not.toHaveBeenCalled();
    expect(mock.webhook.findFirstOrThrow).not.toHaveBeenCalled();
  });

  it('preserves the non-sensitive token metadata view', async () => {
    mock.session.mockRejectedValue(new Error('No MFA'));
    mock.apiToken.findMany.mockResolvedValue([]);
    await expect(tokens.getMany()).resolves.toEqual([]);
    expect(mock.apiToken.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: { id: true, name: true, createdAt: true, expires: true },
      }),
    );
  });

  it('fails closed without designated users, even if the actor is an admin', async () => {
    vi.stubEnv('NEXT_PRIVATE_INTEGRATION_ADMIN_USER_IDS', '');
    await expect(tokens.create(tokenInput)).rejects.toThrow();
    await expect(tokens.delete({ id: 4, teamId: 12 })).rejects.toThrow();
    await expect(hooks.getTeamWebhooks()).rejects.toThrow();
    await expect(hooks.testWebhook({ id: hook.id, event })).rejects.toThrow();
    await expect(hooks.calls.resend(call)).rejects.toThrow();
    expect(mock.apiToken.create).not.toHaveBeenCalled();
    expect(mock.apiToken.delete).not.toHaveBeenCalled();
    expect(mock.webhook.findMany).not.toHaveBeenCalled();
    expect(mock.enqueue).not.toHaveBeenCalled();
  });

  it('checks the actual team role and rejects an alternate team or manager', async () => {
    mock.team.findFirst.mockResolvedValue(null);
    await expect(tokens.create({ ...tokenInput, teamId: 17 })).rejects.toThrow();
    await expect(tokens.delete({ teamId: 17, id: 7 })).rejects.toThrow();
    expect(mock.team.findFirst).not.toHaveBeenCalled();
    await expect(tokens.create(tokenInput)).rejects.toThrow();
    await expect(hooks.createWebhook(definition)).rejects.toThrow();
    expect(mock.team.findFirst).toHaveBeenCalledWith({
      where: {
        id: 12,
        teamGroups: {
          some: {
            teamRole: { in: ['ADMIN'] },
            organisationGroup: {
              organisationGroupMembers: { some: { organisationMember: { userId: 7 } } },
            },
          },
        },
      },
      select: { id: true },
    });
    expect(mock.apiToken.create).not.toHaveBeenCalled();
    expect(mock.webhook.create).not.toHaveBeenCalled();
  });

  it('limits new tokens to 90 days even across months of different lengths', async () => {
    const before = Date.now();
    const result = await tokens.create(tokenInput);
    const { data } = mock.apiToken.create.mock.calls[0][0];
    expect(data.expires.getTime() - before).toBeGreaterThanOrEqual(90 * 86400000);
    expect(data.expires.getTime() - Date.now()).toBeLessThanOrEqual(90 * 86400000);
    expect(data.token).not.toBe(result.token);
    expect(data).toMatchObject(actor);
  });

  it.each([null, '', 'ONE_YEAR', 'SIX_MONTHS', 'unknown'])(
    'rejects invalid token lifetime %s in the service',
    async (expiresIn) => {
      await expect(createApiToken({ ...actor, tokenName: 'app', expiresIn })).rejects.toThrow();
      expect(mock.apiToken.create).not.toHaveBeenCalled();
    },
  );

  it('does not return a stored webhook secret or silently move it on edits', async () => {
    mock.webhook.findMany.mockResolvedValue([{ ...hook, secret: 'redact' }]);
    const result = await hooks.getTeamWebhooks();
    expect(result[0].secret).toBeNull();
    await hooks.editWebhook({ ...definition, secret: '', id: hook.id });
    const { data, where } = mock.webhook.update.mock.calls[0][0];
    expect(data).not.toHaveProperty('secret');
    expect(where.OR).toEqual([{ webhookUrl: url }, { secret: null }, { secret: '' }]);
  });

  it('omits historical sensitive fields at both the query and tRPC boundary', async () => {
    mock.webhook.findFirst.mockResolvedValue({ id: 'wh1' });
    mock.webhookCall.findMany.mockResolvedValue([
      {
        ...call,
        id: 'call1',
        event,
        responseCode: 201,
        status: 'SUCCESS',
        createdAt: new Date(),
        url: 'private-url',
        requestBody: 'private-request',
        responseBody: 'private-response',
        responseHeaders: { cookie: 'private-cookie' },
      },
    ]);
    mock.webhookCall.count.mockResolvedValue(1);
    const result = await hooks.calls.find({ webhookId: 'wh1' });
    expect(result.data[0].responseCode).toBe(201);
    expect(JSON.stringify(result)).not.toContain('private-');
    expect(mock.webhookCall.findMany.mock.calls[0][0].select).toEqual({
      id: true,
      event: true,
      webhookId: true,
      status: true,
      responseCode: true,
      createdAt: true,
    });
  });

  it('queues only the selected test and binds retries to the original endpoint', async () => {
    await hooks.testWebhook({ id: hook.id, event });
    await hooks.calls.resend(call);
    expect(mock.enqueue).toHaveBeenCalledTimes(2);
    expect(mock.enqueue.mock.calls[0][0].payload).toMatchObject({
      webhookId: hook.id,
      event,
      data: { event, webhookEndpoint: url },
    });
    expect(mock.webhookCall.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'log1', webhookId: hook.id, url },
      }),
    );
    expect(mock.enqueue.mock.calls[1][0]).toEqual({
      name: 'internal.execute-webhook',
      payload: {
        webhookId: hook.id,
        event,
        data: { id: 20 },
        manual: { ...actor, updatedAt: hook.updatedAt.toISOString() },
      },
    });
  });

  it('blocks manual operations for unlisted endpoints even during migration', async () => {
    vi.stubEnv('NEXT_PRIVATE_WEBHOOK_ALLOWED_URLS', '{}');
    vi.stubEnv('NEXT_PRIVATE_WEBHOOK_POLICY_MODE', 'audit');
    await expect(hooks.createWebhook(definition)).rejects.toThrow();
    await expect(hooks.editWebhook({ ...definition, id: hook.id })).rejects.toThrow();
    await expect(hooks.testWebhook({ id: hook.id, event })).rejects.toThrow();
    await expect(hooks.calls.resend(call)).rejects.toThrow();
    expect(mock.webhook.create).not.toHaveBeenCalled();
    expect(mock.webhook.update).not.toHaveBeenCalled();
    expect(mock.enqueue).not.toHaveBeenCalled();
  });
});
