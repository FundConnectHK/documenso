import { useMemo } from 'react';

import { Trans, useLingui } from '@lingui/react/macro';
import { WebhookCallStatus } from '@prisma/client';
import { RotateCwIcon } from 'lucide-react';
import { createCallable } from 'react-call';

import { toFriendlyWebhookEventName } from '@documenso/lib/universal/webhook/to-friendly-webhook-event-name';
import { trpc } from '@documenso/trpc/react';
import type { TFindWebhookCallsResponse } from '@documenso/trpc/server/webhook-router/find-webhook-calls.types';
import { Button } from '@documenso/ui/primitives/button';
import { Sheet, SheetContent, SheetTitle } from '@documenso/ui/primitives/sheet';
import { useToast } from '@documenso/ui/primitives/use-toast';

export type WebhookLogsSheetProps = {
  webhookCall: TFindWebhookCallsResponse['data'][number];
};

export const WebhookLogsSheet = createCallable<WebhookLogsSheetProps, string | null>(
  ({ call, webhookCall }) => {
    const { t } = useLingui();
    const { toast } = useToast();

    const { mutateAsync: resendWebhookCall, isPending: isResending } =
      trpc.webhook.calls.resend.useMutation({
        onSuccess: () => {
          toast({ title: t`Webhook queued for resend` });
        },
        onError: () => {
          toast({ title: t`Something went wrong` });
        },
      });

    const generalWebhookDetails = useMemo(() => {
      return [
        {
          header: t`Status`,
          value: webhookCall.status === WebhookCallStatus.SUCCESS ? t`Success` : t`Failed`,
        },
        {
          header: t`Event`,
          value: toFriendlyWebhookEventName(webhookCall.event),
        },
        {
          header: t`Sent`,
          value: new Date(webhookCall.createdAt).toLocaleString(),
        },
        {
          header: t`Response Code`,
          value: webhookCall.responseCode,
        },
      ];
    }, [webhookCall]);

    return (
      <Sheet open={true} onOpenChange={(value) => (!value ? call.end(null) : null)}>
        <SheetContent position="right" size="lg" className="max-w-2xl overflow-y-auto">
          <SheetTitle>
            <h2 className="text-lg font-semibold">
              <Trans>Webhook Details</Trans>
            </h2>
            <p className="font-mono text-xs text-muted-foreground">{webhookCall.id}</p>
          </SheetTitle>

          {/* Content */}
          <div className="flex-1 overflow-y-auto">
            <div className="mt-6">
              <div className="flex items-end justify-between">
                <h4 className="mb-3 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  <Trans>Details</Trans>
                </h4>

                <Button
                  onClick={() =>
                    void resendWebhookCall({
                      webhookId: webhookCall.webhookId,
                      webhookCallId: webhookCall.id,
                    })
                  }
                  tabIndex={-1}
                  loading={isResending}
                  size="sm"
                  className="mb-2"
                >
                  {!isResending && <RotateCwIcon className="mr-2 h-3.5 w-3.5" />}
                  <Trans>Resend</Trans>
                </Button>
              </div>
              <div className="overflow-hidden rounded-lg border border-border">
                <table className="w-full text-left text-sm">
                  <tbody className="divide-y divide-border bg-muted/30">
                    {generalWebhookDetails.map(({ header, value }, index) => (
                      <tr key={index}>
                        <td className="w-1/3 border-r border-border px-4 py-2 font-mono text-xs text-muted-foreground">
                          {header}
                        </td>
                        <td className="break-all px-4 py-2 font-mono text-xs text-foreground">
                          {value}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <p className="mt-5 text-sm text-muted-foreground">
              <Trans>Only delivery metadata is shown to protect confidential information.</Trans>
            </p>
          </div>
        </SheetContent>
      </Sheet>
    );
  },
);
