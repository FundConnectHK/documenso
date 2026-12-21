import React, { createElement } from 'react';

import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { InsertedSignature, type RichTextSignature } from './rich-text-signature';

vi.mock('@lingui/react/macro', async () => ({
  Trans: (await import('react')).Fragment,
  useLingui: () => ({ t: (strings: TemplateStringsArray) => strings[0] }),
}));

beforeAll(() => {
  vi.stubGlobal('React', React);
});

afterAll(() => {
  vi.unstubAllGlobals();
});

const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const wrapped = 'data:image/png;base64,' + png.slice(0, 76) + '\r\n' + png.slice(76);

const render = (signature: RichTextSignature | null, removable: boolean) =>
  renderToStaticMarkup(
    createElement(InsertedSignature, {
      signature,
      onRemove: removable ? vi.fn() : undefined,
    }),
  );

describe.each([false, true])('inserted rich-text signatures (removable: %s)', (removable) => {
  it('normalizes line-wrapped PNGs without enabling removal until image load', () => {
    const html = render({ signatureImageAsBase64: wrapped, typedSignature: null }, removable);

    expect(html).toContain('src="data:image/png;base64,' + png + '"');
    expect(html).not.toContain('Click to remove signature');

    if (removable) {
      expect(html).toContain('disabled=""');
    } else {
      expect(html).not.toContain('<button');
    }
  });

  it('shows a read-only status for missing or unusable signature data', () => {
    for (const signature of [
      null,
      { signatureImageAsBase64: null, typedSignature: ' ' },
      { signatureImageAsBase64: 'data:image/png;base64,missing!', typedSignature: null },
      { signatureImageAsBase64: 'https://example.test/portrait.png', typedSignature: null },
    ]) {
      const html = render(signature, removable);

      expect(html).toContain('role="status"');
      expect(html).toContain('已填寫簽名');
      expect(html).not.toContain('<button');
      expect(html).not.toContain('<img');
    }
  });

  it('preserves typed signatures and only allows removal in the separate signing area', () => {
    const html = render({ signatureImageAsBase64: null, typedSignature: '王 <陳>' }, removable);

    if (removable) {
      expect(html).toContain('<canvas');
      expect(html).toContain('Click to remove signature');
      expect(html).not.toContain('disabled=""');
    } else {
      expect(html).toContain('王 &lt;陳&gt;');
      expect(html).not.toContain('<button');
    }
  });
});
