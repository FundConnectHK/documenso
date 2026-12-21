import { SigningStatus } from '@prisma/client';
import { redirect } from 'react-router';

import { ONBOARDING_INTENT_DRAFT_EXTERNAL_ID_PATTERN } from '@documenso/lib/constants/onboarding';

const unavailable = () =>
  new Response('This signing invitation is no longer available', {
    status: 410,
    headers: { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' },
  });

export const guardRetiredIntentSigning = ({
  externalId,
  signingStatus,
  token,
}: {
  externalId: string | null;
  signingStatus: SigningStatus;
  token?: string;
}) => {
  if (!ONBOARDING_INTENT_DRAFT_EXTERNAL_ID_PATTERN.test(externalId ?? '')) {
    return;
  }

  if (signingStatus === SigningStatus.NOT_SIGNED) {
    throw unavailable();
  }

  // A completed or rejected item in a multi-sign list must not redirect the entire session.
  if (token) {
    const page = signingStatus === SigningStatus.SIGNED ? 'complete' : 'rejected';

    throw redirect(`/sign/${encodeURIComponent(token)}/${page}`);
  }
};

export const guardRetiredIntentTemplate = (externalId: string | null, request: Request) => {
  const requestedId = new URL(request.url).searchParams.get('externalId');

  if (
    ONBOARDING_INTENT_DRAFT_EXTERNAL_ID_PATTERN.test(externalId ?? '') ||
    ONBOARDING_INTENT_DRAFT_EXTERNAL_ID_PATTERN.test(requestedId ?? '')
  ) {
    throw unavailable();
  }
};
