import { SigningViewMode } from '@prisma/client';

import { richTextHasContent } from './rich-text';

export type EnvelopeItemSigningViewSettings = {
  richTextContent?: string | null;
  signingViewMode?: SigningViewMode | null;
};

export const isRichTextContentMeaningful = (content: string | null | undefined) =>
  Boolean(content && richTextHasContent(content));

export const shouldUseRichTextSigningView = (item: EnvelopeItemSigningViewSettings): boolean => {
  const mode = item.signingViewMode ?? SigningViewMode.AUTO;

  if (mode === SigningViewMode.FORCE_PDF) {
    return false;
  }

  if (mode === SigningViewMode.FORCE_RICH_TEXT) {
    return true;
  }

  return isRichTextContentMeaningful(item.richTextContent);
};
