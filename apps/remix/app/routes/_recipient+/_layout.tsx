
import { msg } from '@lingui/core/macro';
import { Outlet, isRouteErrorResponse } from 'react-router';
import { useOptionalSession } from '@documenso/lib/client-only/providers/session';
import { cn } from '@documenso/ui/lib/utils';
import { useAnalytics } from '@documenso/lib/client-only/hooks/use-analytics';
import { i18n } from '@lingui/core';
import { useEffect } from 'react';

import { Header as AuthenticatedHeader } from '~/components/general/app-header';
import { GenericErrorLayout, defaultErrorCodeMap } from '~/components/general/generic-error-layout';
import type { Route } from './+types/_layout';

export function meta() {
  return [
    { title: i18n._(msg`Sign Document - Documenso`) },
    { name: 'robots', content: 'noindex, nofollow, noarchive, nosnippet, noimageindex' },
  ];
}

/**
 * A layout to handle scenarios where the user is a recipient of a given resource
 * where we do not care whether they are authenticated or not.
 *
 * Such as direct template access, or signing.
 */
export default function RecipientLayout({ matches }: Route.ComponentProps) {
  const { sessionData } = useOptionalSession();

  // Hide the header for signing routes (including complete page).
  const hideHeader = matches.some(
    (match) =>
      match?.id === 'routes/_recipient+/sign.$token+/_index' ||
      match?.id === 'routes/_recipient+/sign.$token+/complete' || match?.id === 'routes/_recipient+/d.$token+/_index',
  );

  return (
    <div className="min-h-screen">
      {!hideHeader && sessionData?.user && <AuthenticatedHeader />}

      <main
        className={cn({
          'mt-8 mb-8 px-4 md:mt-12 md:mb-12 md:px-8': !hideHeader,
        })}
      >
        <Outlet />
      </main>
    </div>
  );
}

export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  const analytics = useAnalytics();

  const errorCode = isRouteErrorResponse(error) ? error.status : 500;

  useEffect(() => {
    analytics.captureException(error, { source: 'signing', location: 'recipient_layout_boundary' });
  }, [error]);

  return (
    <GenericErrorLayout
      errorCode={errorCode}
      errorCodeMap={recipientErrorCodeMap}
      secondaryButton={null}
      primaryButton={null}
    />
  );
}

const recipientErrorCodeMap = {
  ...defaultErrorCodeMap,
  410: {
    subHeading: msg`410 Signing invitation unavailable`,
    heading: msg`This signing invitation is no longer available`,
    message: msg`Open Team Onboarding and use the current signing invitation.`,
  },
};
