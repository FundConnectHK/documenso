export const getPdfFileName = (title: string, variant: 'attachment' | 'original' | 'signed') => {
  const baseName = title.trimEnd().replace(/(?:\.pdf)+$/i, '') || 'document';
  const suffix = variant === 'signed' ? '_signed.pdf' : '.pdf';

  return baseName + suffix;
};
