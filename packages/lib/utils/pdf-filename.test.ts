import { describe, expect, it } from 'vitest';

import { getPdfFileName } from './pdf-filename';

describe('contract PDF filenames', () => {
  it.each([
    ['Agreement', 'Agreement'],
    ['Agreement.PDF', 'Agreement'],
    ['Agreement.pDf.PDF  ', 'Agreement'],
    ['意向書.pdf', '意向書'],
    ['terms.pdf.v2', 'terms.pdf.v2'],
    ['.pdf', 'document'],
  ])('uses a single file extension for %s', (title, expected) => {
    expect(getPdfFileName(title, 'attachment')).toBe(expected + '.pdf');
    expect(getPdfFileName(title, 'original')).toBe(expected + '.pdf');
    expect(getPdfFileName(title, 'signed')).toBe(expected + '_signed.pdf');
  });
});
