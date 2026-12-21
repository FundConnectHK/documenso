import { SigningStatus } from '@prisma/client';
import { describe, expect, it } from 'vitest';

import { guardRetiredIntentSigning, guardRetiredIntentTemplate } from './retired-intent-signing.server';

const responseFrom = (guard: () => void) => {
  try {
    guard();
  } catch (error) {
    if (error instanceof Response) {
      return error;
    }

    throw error;
  }

  throw new Error('Expected signing route to stop');
};

const templateRequest = (externalId: string) =>
  new Request('http://localhost/d/template?externalId=' + encodeURIComponent(externalId));

describe.each([
  'service-core-team-onboarding-intent-v1-1',
  'service-core-team-onboarding-intent-v2-12345678901234567890',
])('retired intent route %s', (externalId) => {
  it('returns 410 for pending recipients on signing and embedded routes', () => {
    for (const token of ['test-token', undefined]) {
      const response = responseFrom(() =>
        guardRetiredIntentSigning({ externalId, signingStatus: SigningStatus.NOT_SIGNED, token }),
      );

      expect(response.status).toBe(410);
      expect(response.headers.get('Cache-Control')).toContain('no-store');
    }
  });

  it('leaves completed and rejected recipients on their historical pages', () => {
    for (const signingStatus of [SigningStatus.SIGNED, SigningStatus.REJECTED]) {
      const response = responseFrom(() =>
        guardRetiredIntentSigning({ externalId, signingStatus, token: 'test-token' }),
      );
      const page = signingStatus === SigningStatus.SIGNED ? 'complete' : 'rejected';

      expect(response.status).toBe(302);
      expect(response.headers.get('Location')).toBe('/sign/test-token/' + page);
      expect(() => guardRetiredIntentSigning({ externalId, signingStatus })).not.toThrow();
    }
  });

  it('checks both the stored template and the requested external ID', () => {
    expect(responseFrom(() => guardRetiredIntentTemplate(externalId, templateRequest(''))).status).toBe(410);
    expect(responseFrom(() => guardRetiredIntentTemplate(null, templateRequest(externalId))).status).toBe(410);
  });
});

it.each([
  null,
  'ordinary-document',
  'service-core-tianlong-individual-v2-12-' + 'a'.repeat(64),
  'service-core-formal-onboarding-v1-personal-12-' + 'b'.repeat(64),
  'service-core-formal-onboarding-v1-generic-12-' + 'c'.repeat(64),
])('continues normal signing for %s', (externalId) => {
  expect(() =>
    guardRetiredIntentSigning({ externalId, signingStatus: SigningStatus.NOT_SIGNED, token: 'token' }),
  ).not.toThrow();
  expect(() => guardRetiredIntentTemplate(externalId, templateRequest(externalId ?? ''))).not.toThrow();
});
