import { CONTENT_TEXT_META_DEFAULT_VALUES } from '@documenso/lib/types/envelope-content-meta';
import { setEnvelopeContentsRoute } from '@documenso/trpc/server/envelope-router/set-envelope-contents';
import { expect, test } from '@playwright/test';
import { fetchRequestHandler } from '@trpc/server/adapters/fetch';

import { incrementDocumentId } from '@documenso/lib/server-only/envelope/increment-id';
import { signFieldWithToken } from '@documenso/lib/server-only/field/sign-field-with-token';
import { createPersonalOrganisation } from '@documenso/lib/server-only/organisation/create-organisation';
import { createOrGetShareLink } from '@documenso/lib/server-only/share/create-or-get-share-link';
import { prefixedId } from '@documenso/lib/universal/id';
import { mapSecondaryIdToDocumentId } from '@documenso/lib/utils/envelope';
import { logger } from '@documenso/lib/utils/logger';
import { prisma } from '@documenso/prisma';
import { shareDocumentRoute } from '@documenso/trpc/server/document-router/share-document';
import { router } from '@documenso/trpc/server/trpc';

test('only the sender or a recipient of this document can get a signing card', async () => {
  const makeUser = async () =>
    prisma.user.create({
      data: { email: crypto.randomUUID() + '@example.invalid', emailVerified: new Date() },
    });
  const sender = await makeUser();
  await createPersonalOrganisation({ userId: sender.id });
  const team = await prisma.team.findFirstOrThrow({
    where: { organisation: { ownerUserId: sender.id } },
  });
  const recipient = await makeUser();
  const other = await makeUser();
  const makeDocument = async (recipientEmail: string) =>
    prisma.envelope.create({
      data: {
        id: prefixedId('envelope'),
        secondaryId: (await incrementDocumentId()).formattedDocumentId,
        type: 'DOCUMENT',
        title: 'Signing card fixture',
        internalVersion: 2,
        signatureLevel: 'SES',
        status: 'PENDING',
        source: 'DOCUMENT',
        user: { connect: { id: sender.id } },
        team: { connect: { id: team.id } },
        documentMeta: { create: {} },
        recipients: {
          create: { name: 'Recipient', email: recipientEmail, token: crypto.randomUUID() },
        },
      },
      include: { recipients: true },
    });
  const envelope = await makeDocument(recipient.email);
  const documentId = mapSecondaryIdToDocumentId(envelope.secondaryId);
  const token = envelope.recipients[0].token;

  const senderCard = await createOrGetShareLink({ documentId, userId: sender.id });
  expect(senderCard.email).toBe(sender.email);
  const recipientCard = await createOrGetShareLink({ documentId, token });
  expect(recipientCard.email).toBe(recipient.email);
  expect(await createOrGetShareLink({ documentId, userId: recipient.id })).toEqual(recipientCard);

  await expect(createOrGetShareLink({ documentId, userId: other.id })).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
  await expect(createOrGetShareLink({ documentId: 0, userId: other.id })).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
  const route = 'document.share';
  const req = new Request(`http://localhost/api/trpc/${route},${route}?batch=1`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      0: { json: { documentId, token: 'unrelated-fixture-token' } },
      1: { json: { documentId: 0, token: 'unrelated-fixture-token' } },
    }),
  });
  const response = await fetchRequestHandler({
    req,
    endpoint: '/api/trpc',
    router: router({ document: router({ share: shareDocumentRoute }) }),
    createContext: () => ({
      user: null,
      session: null,
      teamId: undefined,
      req,
      res: new Response(),
      logger,
      metadata: { source: 'app', auth: null, requestMetadata: {} },
    }),
  });
  expect(response.status).toBe(404);
  const [unrelated, missing] = await response.json();
  expect(unrelated.error.json.data.code).toBe('NOT_FOUND');
  expect(unrelated.error.json.data).not.toHaveProperty('stack');
  expect(unrelated).toEqual(missing);

  const otherEnvelope = await makeDocument(other.email);
  await expect(
    createOrGetShareLink({
      documentId: mapSecondaryIdToDocumentId(otherEnvelope.secondaryId),
      token,
    }),
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });

  // The storage constraint also applies to writes from older application revisions.
  await expect(
    prisma.documentShareLink.create({
      data: {
        envelopeId: envelope.id,
        email: other.email,
        slug: crypto.randomUUID(),
      },
    }),
  ).rejects.toThrow(/share_card_participant|Sharing is unavailable/);
  await expect(
    prisma.documentShareLink.update({
      where: { id: senderCard.id },
      data: { email: other.email },
    }),
  ).rejects.toThrow(/share_card_participant|Sharing is unavailable/);
  expect(await prisma.documentShareLink.count({ where: { envelopeId: envelope.id } })).toBe(2);
  expect(await prisma.recipient.findUniqueOrThrow({ where: { id: envelope.recipients[0].id } })).toEqual(
    envelope.recipients[0],
  );

  const item = await prisma.envelopeItem.create({
    data: {
      id: crypto.randomUUID(),
      title: 'Signature fixture',
      order: 1,
      envelope: { connect: { id: envelope.id } },
      documentData: { create: { type: 'BYTES_64', data: '', initialData: '' } },
    },
  });
  const ownerSession = await prisma.session.create({
    data: { userId: sender.id, sessionToken: crypto.randomUUID(), expiresAt: new Date(Date.now() + 60_000) },
  });
  const content = { envelopeItemId: item.id, dataContentId: null, contentMeta: CONTENT_TEXT_META_DEFAULT_VALUES };
  const request = new Request('http://localhost/api/trpc/envelope.content.set', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ json: { envelopeId: envelope.id, contents: [content] } }),
  });
  const contentResponse = await fetchRequestHandler({
    req: request,
    endpoint: '/api/trpc',
    router: router({ envelope: router({ content: router({ set: setEnvelopeContentsRoute }) }) }),
    createContext: () => ({
      user: sender,
      session: ownerSession,
      teamId: team.id,
      req: request,
      res: new Response(),
      logger,
      metadata: { source: 'app', auth: null, requestMetadata: {} },
    }),
  });
  expect(contentResponse.status).toBe(409);
  expect(await prisma.envelopeContent.count({ where: { envelopeId: envelope.id } })).toBe(0);
  const field = await prisma.field.create({
    data: {
      envelopeId: envelope.id,
      envelopeItemId: item.id,
      recipientId: envelope.recipients[0].id,
      type: 'SIGNATURE',
      page: 1,
      customText: '',
      inserted: false,
    },
  });
  await signFieldWithToken({ token, fieldId: field.id, value: 'Fixture signer' });
  expect(await prisma.signature.findUniqueOrThrow({ where: { fieldId: field.id } })).toMatchObject({
    recipientId: envelope.recipients[0].id,
    typedSignature: 'Fixture signer',
  });
});
