import contentDisposition from 'content-disposition';

import { getOptionalSession } from '@documenso/auth/server/lib/utils/get-session';
import { getDocumentAndSenderByToken } from '@documenso/lib/server-only/document/get-document-by-token';
import { getRecipientSignedPdfAccessState } from '@documenso/lib/server-only/document/recipient-signed-pdf-access';
import { getFileServerSide } from '@documenso/lib/universal/upload/get-file.server';
import { getPdfFileName } from '@documenso/lib/utils/pdf-filename';

import type { Route } from './+types/download.$itemId';

export async function loader({ params, request }: Route.LoaderArgs) {
  const { token, itemId } = params;
  if (!token || !itemId) {
    throw new Response('Not Found', { status: 404 });
  }

  const { user } = await getOptionalSession(request);
  const document = await getDocumentAndSenderByToken({ token, userId: user?.id }).catch(() => null);

  if (
    !document ||
    getRecipientSignedPdfAccessState(document, document.recipients[0]) !== 'downloadable'
  ) {
    throw new Response('Not Found', {
      status: 404,
      headers: { 'Cache-Control': 'private, no-store' },
    });
  }

  const item = document.envelopeItems.find(({ id }) => id === itemId);

  if (!item) {
    throw new Response('Not Found', {
      status: 404,
      headers: { 'Cache-Control': 'private, no-store' },
    });
  }

  const file = await getFileServerSide(item.documentData);
  const filename = getPdfFileName(item.title, 'signed');

  return new Response(file, {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': contentDisposition(filename),
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
}
