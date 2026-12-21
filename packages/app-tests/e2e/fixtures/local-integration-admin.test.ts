import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApiToken } from './api-token';

const mock = vi.hoisted(() => ({
  user: { findUnique: vi.fn() },
  team: { findFirst: vi.fn() },
  apiToken: { create: vi.fn() },
}));
vi.mock('@documenso/prisma', () => ({ prisma: mock }));

const request = { userId: 31, teamId: 9, tokenName: 'fixture', expiresIn: null };

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('TEST_WORKER_INDEX', '0');
  vi.stubEnv('NEXT_PRIVATE_DATABASE_URL', 'postgresql://localhost:5432/db');
  vi.stubEnv('NEXT_PUBLIC_WEBAPP_URL', 'http://localhost:3000');
  vi.stubEnv('NEXT_PRIVATE_INTEGRATION_ADMIN_USER_IDS', '4');
  mock.user.findUnique.mockResolvedValue({ email: 'c012345678@test.documenso.com' });
  mock.team.findFirst.mockResolvedValue({
    organisation: { owner: { email: 'f012345678@test.documenso.com' } },
  });
  mock.apiToken.create.mockResolvedValue({ id: 77 });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('local historical API token fixture', () => {
  it('represents seeded admin and manager tokens without granting management access', async () => {
    const before = Date.now();
    const result = await createApiToken(request);
    expect(mock.team.findFirst.mock.calls[0][0].where).toMatchObject({
      id: 9,
      teamGroups: {
        some: {
          teamRole: { in: ['ADMIN', 'MANAGER'] },
          organisationGroup: {
            organisationGroupMembers: { some: { organisationMember: { userId: 31 } } },
          },
        },
      },
    });
    const { data } = mock.apiToken.create.mock.calls[0][0];
    expect(data).toMatchObject({ teamId: 9, userId: 31 });
    expect(data.expires.getTime()).toBeGreaterThanOrEqual(before + 86_400_000);
    expect(data.expires.getTime()).toBeLessThanOrEqual(Date.now() + 86_400_000);
    expect(data.token).not.toEqual(result.token);
    expect(process.env.NEXT_PRIVATE_INTEGRATION_ADMIN_USER_IDS).toBe('4');
  });

  it.each([
    ['NODE_ENV', 'production'],
    ['TEST_WORKER_INDEX', ''],
    ['NEXT_PRIVATE_DATABASE_URL', 'postgresql://remote.example/test'],
    ['NEXT_PRIVATE_DATABASE_URL', 'postgresql://localhost/db?host=remote.example'],
    ['NEXT_PUBLIC_WEBAPP_URL', 'https://remote.example'],
  ])(
    'refuses non-local or non-worker settings for %s before any database operation',
    async (key, value) => {
      vi.stubEnv(key, value);
      await expect(createApiToken(request)).rejects.toThrow();
      expect(mock.user.findUnique).not.toHaveBeenCalled();
      expect(mock.team.findFirst).not.toHaveBeenCalled();
      expect(mock.apiToken.create).not.toHaveBeenCalled();
    },
  );

  it('refuses a real user, a real organisation or a missing team membership', async () => {
    mock.user.findUnique.mockResolvedValueOnce({ email: 'admin@example.com' });
    await expect(createApiToken(request)).rejects.toThrow();
    mock.team.findFirst.mockResolvedValueOnce({
      organisation: { owner: { email: 'admin@example.com' } },
    });
    await expect(createApiToken(request)).rejects.toThrow();
    mock.team.findFirst.mockResolvedValueOnce(null);
    await expect(createApiToken(request)).rejects.toThrow();
    expect(mock.apiToken.create).not.toHaveBeenCalled();
  });
});
