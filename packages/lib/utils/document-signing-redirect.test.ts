import { describe, expect, it } from 'vitest';

import { getRecipientSigningRedirectUrl } from './document';

const returnUrl = 'https://team.example.test/platform-onboarding?application_id=1&contract_return=1';
const formalExternalId = `service-core-formal-onboarding-v1-personal-1-${'a'.repeat(64)}`;

describe('recipient signing return URL', () => {
  it('returns the formal onboarding applicant to the team portal', () => {
    expect(getRecipientSigningRedirectUrl(formalExternalId, 1, returnUrl)).toBe(returnUrl);
  });

  it('keeps the formal onboarding counter-signer in Documenso', () => {
    expect(getRecipientSigningRedirectUrl(formalExternalId, 2, returnUrl)).toBeNull();
  });

  it('preserves redirects for other documents', () => {
    expect(getRecipientSigningRedirectUrl('other-document', 2, returnUrl)).toBe(returnUrl);
    expect(getRecipientSigningRedirectUrl(null, null, null)).toBeNull();
  });
});
