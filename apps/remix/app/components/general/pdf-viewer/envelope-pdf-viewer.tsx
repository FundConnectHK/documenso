

import { useCurrentEnvelopeRender } from '@documenso/lib/client-only/providers/envelope-render-provider';
import { PDF_VIEWER_ERROR_MESSAGES } from '@documenso/lib/constants/pdf-viewer-i18n';
import { cn } from '@documenso/ui/lib/utils';
import { Alert, AlertDescription, AlertTitle } from '@documenso/ui/primitives/alert';
import type { MessageDescriptor } from '@lingui/core';
import { Trans, useLingui } from '@lingui/react/macro';
import  { useMemo, useRef } from 'react';

import type { PDFViewerProps } from './pdf-viewer';
import PDFViewerLazy from './pdf-viewer-lazy';
import { PdfViewerLoadingState } from './pdf-viewer-states';
import type { EnvelopePdfViewerToolbarControl } from './pdf-viewer-toolbar';
import { EnvelopePdfViewerToolbar } from './pdf-viewer-toolbar';

export type EnvelopePdfViewerProps = {
  /**
   * The error message to render when there is an error.
   */
  errorMessage: { title: MessageDescriptor; description: MessageDescriptor } | null;

  toolbar?: EnvelopePdfViewerToolbarControl[];

  toolbarClassName?: string;
} & Omit<PDFViewerProps, 'data'>;

export const EnvelopePdfViewer = ({
  errorMessage,
  toolbar,
  toolbarClassName,
  className,
  ...props
}: EnvelopePdfViewerProps) => {
  const { t } = useLingui();

  const $el = useRef<HTMLDivElement>(null);

  const { currentEnvelopeItem, getPdfBuffer, renderError, viewerControls } = useCurrentEnvelopeRender();

  const pdfBuffer = currentEnvelopeItem ? getPdfBuffer(currentEnvelopeItem.id) : null;

  const data = useMemo(() => {
    if (!pdfBuffer || pdfBuffer.status !== 'loaded') {
      return null;
    }

    return pdfBuffer.file;
  }, [pdfBuffer]);

  if (renderError || !currentEnvelopeItem) {
    return (
      <div ref={$el} className={cn('h-full w-full max-w-[800px]', className)} {...props}>
        {renderError ? (
          <Alert variant="destructive" className="mb-4 max-w-[800px]">
            <AlertTitle>{t(errorMessage?.title || PDF_VIEWER_ERROR_MESSAGES.default.title)}</AlertTitle>
            <AlertDescription>
              {t(errorMessage?.description || PDF_VIEWER_ERROR_MESSAGES.default.description)}
            </AlertDescription>
          </Alert>
        ) : (
          <div className="flex h-[80vh] max-h-[60rem] w-full flex-col items-center justify-center overflow-hidden rounded">
            <p className="text-muted-foreground text-sm">
              <Trans>No document found</Trans>
            </p>
          </div>
        )}
      </div>
    );
  }

  if (pdfBuffer?.status === 'error') {
    return (
      <div ref={$el} className={cn('h-full w-full max-w-[800px]', className)} {...props}>
        <Alert variant="destructive" className="mb-4 max-w-[800px]">
          <AlertTitle>{t(errorMessage?.title || PDF_VIEWER_ERROR_MESSAGES.default.title)}</AlertTitle>
          <AlertDescription>
            {t(errorMessage?.description || PDF_VIEWER_ERROR_MESSAGES.default.description)}
          </AlertDescription>
        </Alert>
      </div>
    );
  }

  if (!data) {
    return (
      <div ref={$el} className={cn('h-full w-full max-w-[800px]', className)} {...props}>
        <PdfViewerLoadingState />
      </div>
    );
  }

  return (
    <>
      <PDFViewerLazy
        key={`${currentEnvelopeItem.envelopeId}-${currentEnvelopeItem.id}`}
        {...props}
        className={cn('h-full w-full', className)}
        data={data}
        zoom={viewerControls.zoom}
        maxPageWidth={800}
      />

      {toolbar && toolbar.length > 0 && (
        <EnvelopePdfViewerToolbar
          controls={toolbar}
          scrollParentRef={props.scrollParentRef}
          className={toolbarClassName}
        />
      )}
    </>
  );
};

export default EnvelopePdfViewer;
