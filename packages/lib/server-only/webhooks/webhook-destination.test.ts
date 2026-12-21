import { WebhookTriggerEvents } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { JobRunIO } from '../../jobs/client/_internal/job';
import { run } from '../../jobs/definitions/internal/execute-webhook.handler';
import { assertWebhookDestination } from './webhook-destination';

const mock = vi.hoisted(() => ({
  team: { findFirst: vi.fn() },
  webhook: { findUniqueOrThrow: vi.fn() },
  webhookCall: { create: vi.fn() },
  warn: vi.fn(),
  lookup: vi.fn(),
  fetch: vi.fn(),
}));
vi.mock('@documenso/prisma', () => ({ prisma: mock }));
vi.mock('../../utils/logger', () => ({ logger: { warn: mock.warn } }));
vi.mock('node:dns/promises', () => ({ lookup: mock.lookup }));

const url = 'https://receiver.example/callback?partner=1';
const event = WebhookTriggerEvents.DOCUMENT_COMPLETED;
const hook = {
  teamId: 5,
  id: 'hook',
  enabled: true,
  webhookUrl: url,
  updatedAt: new Date(),
  eventTriggers: [event],
  secret: 'test-secret',
};
const payload = { event, webhookId: hook.id, data: { id: 100 } };
const manual = { teamId: hook.teamId, userId: 4, updatedAt: hook.updatedAt.toISOString() };
const io: JobRunIO = {
  runTask: async (_key, callback) => callback(),
  triggerJob: vi.fn(),
  wait: vi.fn(),
  logger: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn(), log: vi.fn() },
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('NEXT_PRIVATE_WEBHOOK_ALLOWED_URLS', JSON.stringify({ 5: [url] }));
  vi.stubEnv('NEXT_PRIVATE_WEBHOOK_POLICY_MODE', 'audit');
  vi.stubEnv('NEXT_PRIVATE_INTEGRATION_ADMIN_USER_IDS', '4');
  vi.stubGlobal('fetch', mock.fetch);
  mock.fetch.mockResolvedValue(new Response('{}', { status: 200 }));
  mock.webhook.findUniqueOrThrow.mockResolvedValue(hook);
  mock.team.findFirst.mockResolvedValue({ id: 5 });
  mock.lookup.mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('team webhook destinations', () => {
  it.each([
    'http://receiver.example/callback?partner=1',
    'https://user:pass@receiver.example/path',
    'https://receiver.example/path#fragment',
    'https://*.example/callback',
    'https://localhost/callback',
    'https://127.0.0.1/callback',
  ])('refuses unsafe configured URL %s', (unsafeUrl) => {
    vi.stubEnv('NEXT_PRIVATE_WEBHOOK_ALLOWED_URLS', JSON.stringify({ 5: [unsafeUrl] }));
    expect(() => assertWebhookDestination({ teamId: 5, url: unsafeUrl, action: 'test' })).toThrow();
  });

  it('matches only the exact URL and the specific team', () => {
    expect(() => assertWebhookDestination({ teamId: 5, url, action: 'test' })).not.toThrow();
    expect(() => assertWebhookDestination({ teamId: 6, url, action: 'test' })).toThrow();
    for (const candidate of [
      url + '2',
      url.replace('callback', 'other'),
      url.replace('.example', '.example:8443'),
    ]) {
      expect(() =>
        assertWebhookDestination({ teamId: 5, url: candidate, action: 'resend' }),
      ).toThrow();
    }
  });

  it('keeps approved production callbacks in strict mode, with the original event and secret', async () => {
    vi.stubEnv('NEXT_PRIVATE_WEBHOOK_POLICY_MODE', 'strict');
    vi.stubEnv('NEXT_PRIVATE_INTEGRATION_ADMIN_USER_IDS', '');
    await expect(run({ payload, io })).resolves.toMatchObject({ success: true, status: 200 });
    expect(mock.fetch).toHaveBeenCalledTimes(1);
    const [address, options] = mock.fetch.mock.calls[0];
    expect(address).toBe(url);
    expect(options).toMatchObject({
      method: 'POST',
      redirect: 'manual',
      headers: { 'X-Documenso-Secret': hook.secret },
    });
    expect(JSON.parse(options.body)).toMatchObject({ event, payload: payload.data });
    expect(mock.team.findFirst).not.toHaveBeenCalled();
  });

  it('keeps replay data server-side and does not persist returned credentials or transport errors', async () => {
    mock.fetch.mockResolvedValueOnce(
      new Response('private-body', {
        status: 201,
        headers: { 'set-cookie': 'private-cookie' },
      }),
    );
    await run({ payload, io });
    mock.fetch.mockRejectedValueOnce(new Error('private-error'));
    await expect(run({ payload, io })).rejects.toThrow();
    const rows = mock.webhookCall.create.mock.calls.map(([args]) => args.data);
    expect(rows[0].responseCode).toBe(201);
    expect(rows[1].responseCode).toBe(0);
    for (const row of rows) {
      expect(row).not.toHaveProperty('responseBody');
      expect(row).not.toHaveProperty('responseHeaders');
      expect(row.requestBody).toEqual({ payload: payload.data });
      expect(JSON.stringify(row)).not.toContain('private-');
      expect(JSON.stringify(row)).not.toContain(hook.secret);
    }
  });

  it('logs an unlisted historical automatic delivery without logging the URL or secret', async () => {
    vi.stubEnv('NEXT_PRIVATE_WEBHOOK_ALLOWED_URLS', undefined);
    await expect(run({ payload, io })).resolves.toMatchObject({ success: true });
    expect(mock.warn).toHaveBeenCalledWith({
      msg: 'Unlisted automatic webhook destination',
      teamId: 5,
      webhookId: 'hook',
    });
    expect(mock.fetch).toHaveBeenCalledTimes(1);
  });

  it('allows existing public automatic callbacks without configuration but still protects manual calls and DNS', async () => {
    vi.stubEnv('NEXT_PRIVATE_WEBHOOK_POLICY_MODE', undefined);
    vi.stubEnv('NEXT_PRIVATE_WEBHOOK_ALLOWED_URLS', undefined);
    await expect(run({ payload: { ...payload, manual }, io })).rejects.toThrow();
    mock.lookup.mockRejectedValueOnce(new Error('DNS unavailable'));
    await expect(run({ payload, io })).rejects.toThrow();
    mock.lookup.mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }]);
    await expect(run({ payload, io })).rejects.toThrow();
    expect(mock.fetch).not.toHaveBeenCalled();
    await expect(run({ payload, io })).resolves.toMatchObject({ success: true, status: 200 });
    expect(mock.fetch).toHaveBeenCalledTimes(1);
  });

  it.each(['strict', 'typo'])('denies unapproved automatic delivery in %s mode', async (mode) => {
    vi.stubEnv('NEXT_PRIVATE_WEBHOOK_POLICY_MODE', mode);
    vi.stubEnv('NEXT_PRIVATE_WEBHOOK_ALLOWED_URLS', '{}');
    await expect(run({ payload, io })).rejects.toThrow();
    expect(mock.fetch).not.toHaveBeenCalled();
  });

  it('requires public resolution for an approved automatic destination by default', async () => {
    vi.stubEnv('NEXT_PRIVATE_WEBHOOK_POLICY_MODE', undefined);
    mock.lookup.mockRejectedValueOnce(new Error('DNS unavailable'));
    await expect(run({ payload, io })).rejects.toThrow();
    expect(mock.fetch).not.toHaveBeenCalled();
    await expect(run({ payload, io })).resolves.toMatchObject({ success: true, status: 200 });
  });

  it('checks policy changes after manual enqueue, including in audit mode', async () => {
    vi.stubEnv('NEXT_PRIVATE_WEBHOOK_ALLOWED_URLS', '{}');
    await expect(run({ payload: { ...payload, manual }, io })).rejects.toThrow();
    expect(mock.fetch).not.toHaveBeenCalled();
  });

  it('requires public DNS confirmation before manual or strict automatic delivery', async () => {
    mock.lookup.mockRejectedValueOnce(new Error('lookup failed')).mockResolvedValueOnce([]);
    await expect(run({ payload: { ...payload, manual }, io })).rejects.toThrow();
    vi.stubEnv('NEXT_PRIVATE_WEBHOOK_POLICY_MODE', 'strict');
    await expect(run({ payload, io })).rejects.toThrow();
    expect(mock.fetch).not.toHaveBeenCalled();
    await expect(run({ payload, io })).resolves.toMatchObject({ success: true });
    expect(mock.fetch).toHaveBeenCalledTimes(1);
  });

  it('denies a manual job when its operator loses permission or the hook changes', async () => {
    const job = { payload: { ...payload, manual }, io };
    mock.team.findFirst.mockResolvedValueOnce(null);
    await expect(run(job)).rejects.toThrow();
    mock.webhook.findUniqueOrThrow.mockResolvedValueOnce({ ...hook, updatedAt: new Date(0) });
    await expect(run(job)).rejects.toThrow();
    expect(mock.fetch).not.toHaveBeenCalled();
  });

  it('ignores disabled, unsubscribed, and non-public destinations at delivery time', async () => {
    mock.webhook.findUniqueOrThrow.mockResolvedValueOnce({ ...hook, enabled: false });
    await expect(run({ payload, io })).rejects.toThrow();
    mock.webhook.findUniqueOrThrow.mockResolvedValueOnce({ ...hook, eventTriggers: [] });
    await expect(run({ payload, io })).rejects.toThrow();
    mock.lookup.mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }]);
    await expect(run({ payload, io })).rejects.toThrow();
    expect(mock.fetch).not.toHaveBeenCalled();
  });
});
