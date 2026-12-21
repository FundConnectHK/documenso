import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { listDocumentsHandler } from './list-documents';
import { subscribeHandler } from './subscribe';
import { unsubscribeHandler } from './unsubscribe';

const mock = vi.hoisted(() => ({
  lookup: vi.fn(),
  validate: vi.fn(),
  team: { findFirst: vi.fn() },
  webhook: { create: vi.fn(), findFirst: vi.fn(), delete: vi.fn() },
  envelope: { findFirst: vi.fn() },
}));
vi.mock('@documenso/prisma', () => ({ prisma: mock }));
vi.mock('./validateApiToken', () => ({ validateApiToken: mock.validate }));
vi.mock('../../../utils/logger', () => ({ logger: { warn: vi.fn() } }));
vi.mock('node:dns/promises', () => ({
  lookup: mock.lookup,
}));

const url = 'https://receiver.example/hooks/partner';
const request = () =>
  new Request('https://example.invalid/', {
    method: 'POST',
    headers: { authorization: 'Bearer dummy' },
    body: JSON.stringify({ webhookUrl: url, eventTrigger: 'DOCUMENT_COMPLETED', webhookId: 'wh1' }),
  });

beforeEach(() => {
  vi.resetAllMocks();
  mock.lookup.mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
  vi.stubEnv('NEXT_PRIVATE_INTEGRATION_ADMIN_USER_IDS', '3');
  vi.stubEnv('NEXT_PRIVATE_ZAPIER_TOKEN_IDS', '17');
  vi.stubEnv('NEXT_PRIVATE_WEBHOOK_ALLOWED_URLS', JSON.stringify({ 1: [url] }));
  mock.validate.mockResolvedValue({
    id: 17,
    userId: 3,
    teamId: 1,
    user: { id: 3, disabled: false },
    team: { organisation: { owner: { disabled: false } } },
  });
  mock.team.findFirst.mockResolvedValue({ id: 1 });
  mock.webhook.create.mockResolvedValue({ id: 'wh1' });
  mock.webhook.findFirst.mockResolvedValue({ webhookUrl: url });
  mock.webhook.delete.mockResolvedValue({ id: 'wh1' });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('Zapier integration', () => {
  it('does not grant webhook administration to ordinary tokens', async () => {
    vi.stubEnv('NEXT_PRIVATE_ZAPIER_TOKEN_IDS', undefined);
    for (const handler of [subscribeHandler, unsubscribeHandler, listDocumentsHandler]) {
      expect((await handler(request())).status).toBe(403);
    }
    expect(mock.webhook.create).not.toHaveBeenCalled();
    expect(mock.webhook.delete).not.toHaveBeenCalled();
  });

  it('rejects a revoked role and an unlisted endpoint', async () => {
    mock.team.findFirst.mockResolvedValueOnce(null);
    expect((await subscribeHandler(request())).status).toBe(403);
    vi.stubEnv('NEXT_PRIVATE_WEBHOOK_ALLOWED_URLS', '{}');
    expect((await subscribeHandler(request())).status).toBe(403);
    expect((await unsubscribeHandler(request())).status).toBe(403);
    expect(mock.webhook.create).not.toHaveBeenCalled();
    expect(mock.webhook.delete).not.toHaveBeenCalled();
  });

  it('only changes the authorised team and never reads a live document for a sample', async () => {
    expect((await subscribeHandler(request())).status).toBe(200);
    expect(mock.webhook.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ teamId: 1, userId: 3, webhookUrl: url }),
      }),
    );
    expect((await unsubscribeHandler(request())).status).toBe(200);
    expect(mock.webhook.delete).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          teamId: 1,
          userId: 3,
          id: 'wh1',
          webhookUrl: url,
          secret: null,
        }),
      }),
    );
    expect((await listDocumentsHandler(request())).status).toBe(200);
    expect(mock.envelope.findFirst).not.toHaveBeenCalled();
  });
});
