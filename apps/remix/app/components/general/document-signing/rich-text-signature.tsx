import { useState } from 'react';

import { Trans, useLingui } from '@lingui/react/macro';

import { isBase64Image } from '@documenso/lib/constants/signatures';
import { SignatureRender } from '@documenso/ui/primitives/signature-pad/signature-render';

export type RichTextSignature = {
  signatureImageAsBase64: string | null;
  typedSignature: string | null;
};

type InsertedSignatureProps = {
  signature?: RichTextSignature | null;
  disabled?: boolean;
  onRemove?: () => void;
};

const normalizePng = (value: string | null | undefined) => {
  if (!value || !isBase64Image(value)) {
    return null;
  }

  const src = value.replace(/[\t\n\f\r ]/g, '');
  return /^data:image\/png;base64,[a-zA-Z0-9+/]+={0,2}$/.test(src) ? src : null;
};

export const InsertedSignature = ({ signature, disabled, onRemove }: InsertedSignatureProps) => {
  const { t } = useLingui();
  const [image, setImage] = useState<{ src: string; loaded: boolean }>();
  const src = normalizePng(signature?.signatureImageAsBase64);
  const typed = signature?.typedSignature;
  const loaded = image?.src === src ? image?.loaded : undefined;

  if (loaded === false || (!src && !typed?.trim())) {
    return (
      <span role="status" className="text-sm text-muted-foreground">
        <Trans>已填寫簽名，暫時無法顯示。</Trans>
      </span>
    );
  }

  const preview = src ? (
    <img
      key={src}
      src={src}
      alt={t`Signature`}
      className={
        onRemove
          ? 'max-h-20 max-w-full object-contain'
          : 'inline max-h-10 max-w-[120px] object-contain align-middle'
      }
      ref={(img) => {
        if (img?.complete && loaded === undefined) {
          setImage({ src, loaded: img.naturalWidth > 0 });
        }
      }}
      onLoad={() => setImage({ src, loaded: true })}
      onError={() => setImage({ src, loaded: false })}
    />
  ) : onRemove ? (
    <SignatureRender value={typed ?? ''} className="h-20 w-full" />
  ) : (
    <span className="my-0 inline rounded bg-muted/30 px-1 py-0.5 align-middle text-sm italic">
      {typed}
    </span>
  );

  if (!onRemove) {
    return preview;
  }

  const pending = Boolean(src && !loaded);

  return (
    <button
      type="button"
      onClick={onRemove}
      disabled={disabled || pending}
      className="flex h-24 w-full items-center justify-center rounded-md border border-transparent transition-colors hover:border-border hover:bg-muted/30 disabled:cursor-not-allowed disabled:opacity-50"
      title={pending ? undefined : t`Click to remove signature`}
    >
      {preview}
    </button>
  );
};
