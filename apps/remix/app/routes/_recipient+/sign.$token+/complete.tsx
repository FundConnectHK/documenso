import { useEffect, useState } from 'react';

import { Trans } from '@lingui/react/macro';
import { CheckCircle2, Clock8, DownloadIcon } from 'lucide-react';
import { data, useRevalidator } from 'react-router';
import { match } from 'ts-pattern';

import signingCelebration from '@documenso/assets/images/signing-celebration.png';
import { getOptionalSession } from '@documenso/auth/server/lib/utils/get-session';
import { getRecipientCompletionView } from '@documenso/lib/server-only/document/get-recipient-completion-view';
import { SigningCard3D } from '@documenso/ui/components/signing-card';
import { Badge } from '@documenso/ui/primitives/badge';
import { Button } from '@documenso/ui/primitives/button';

import { DocumentSigningAuthPageView } from '~/components/general/document-signing/document-signing-auth-page';

import type { Route } from './+types/complete';

const privateHeaders = { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' };

export const headers: Route.HeadersFunction = () => privateHeaders;

export async function loader({ params, request }: Route.LoaderArgs) {
  const { user } = await getOptionalSession(request);
  const view = await getRecipientCompletionView({ token: params.token, userId: user?.id });

  if (!view) {
    throw new Response('Not Found', { status: 404, headers: privateHeaders });
  }

  return data(view, { headers: privateHeaders });
}

const SealInProgress = () => {
  const { revalidate, state } = useRevalidator();
  const [needsManualRefresh, setNeedsManualRefresh] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let attempts = 0;
    let timer: number;

    const scheduleCheck = () => {
      timer = window.setTimeout(() => {
        void check();
      }, 2500);
    };

    const check = async () => {
      await revalidate().catch(() => undefined);

      if (cancelled) {
        return;
      }

      attempts += 1;
      if (attempts < 12) {
        scheduleCheck();
      } else {
        setNeedsManualRefresh(true);
      }
    };

    scheduleCheck();

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [revalidate]);

  return (
    <div className="mt-4 flex flex-col items-center gap-3 text-center text-sm" role="status">
      <span>
        <Trans>Your signature is recorded. The signed PDF is being prepared.</Trans>
      </span>
      {needsManualRefresh && (
        <Button
          variant="outline"
          onClick={() => void revalidate().catch(() => undefined)}
          disabled={state !== 'idle'}
        >
          <Trans>Check again</Trans>
        </Button>
      )}
    </div>
  );
};

export default function CompletedSigningPage({ loaderData, params }: Route.ComponentProps) {
  if (!loaderData.isDocumentAccessValid) {
    return (
      <DocumentSigningAuthPageView
        email={loaderData.recipientEmail}
        emailHasAccount={!loaderData.recipientEmail}
      />
    );
  }

  const { details, files, signedPdfAccess, status } = loaderData;
  const showsSignedStatus = status === 'completed' || status === 'signed' || status === 'sealing';

  return (
    <div className="-mx-4 flex flex-col items-center overflow-hidden px-4 pt-16 md:-mx-8 md:px-8 lg:pt-20 xl:pt-28">
      <div className="relative mt-6 flex w-full flex-col items-center justify-center">
        <div className="flex flex-col items-center">
          {details && (
            <>
              <Badge
                variant="neutral"
                size="default"
                className="mb-6 rounded-xl border bg-transparent"
              >
                <span className="block max-w-[10rem] truncate font-medium md:max-w-[20rem]">
                  {details.title}
                </span>
              </Badge>
              <SigningCard3D
                name={details.recipientName}
                signature={details.signature ?? undefined}
                signingCelebrationImage={signingCelebration}
              />
            </>
          )}

          {showsSignedStatus ? (
            <div className="mt-4 flex items-center text-center text-documenso-700">
              <CheckCircle2 className="mr-2 h-5 w-5" aria-hidden="true" />
              <span className="text-sm">文件已簽署</span>
            </div>
          ) : (
            <div className="mt-4 flex items-center text-center text-sm">
              <Clock8 className="mr-2 h-5 w-5" aria-hidden="true" />
              {match(status)
                .with('pending', () => <>等待簽署</>)
                .with('rejected', () => <>文件已被拒絕</>)
                .otherwise(() => (
                  <>文件不再可供簽署</>
                ))}
            </div>
          )}

          {status === 'sealing' && <SealInProgress key={params.token} />}
          {status === 'signed' && <p className="mt-4 text-center text-sm">等待其他人簽署</p>}

          {files.length > 0 && (
            <div className="mt-6 flex w-full max-w-xs flex-col items-center gap-3">
              {files.map((item) => (
                <Button key={item.id} asChild className="max-w-full">
                  <a href={item.url} download>
                    <DownloadIcon className="mr-2 h-4 w-4 shrink-0" aria-hidden="true" />
                    <span className="shrink-0">
                      <Trans>Download PDF</Trans>
                    </span>
                    {files.length > 1 && (
                      <span className="ml-2 truncate" title={item.title}>
                        {item.title}
                      </span>
                    )}
                  </a>
                </Button>
              ))}
            </div>
          )}
          {signedPdfAccess === 'email_attachment' && (
            <p className="mt-6 max-w-xs text-center text-sm text-muted-foreground">
              <Trans>
                Online download is unavailable for this verification setting. If the completion
                email includes the signed PDF, open it from the email.
              </Trans>
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
