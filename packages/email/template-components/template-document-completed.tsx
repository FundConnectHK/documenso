import { Trans } from '@lingui/react/macro';

import { Button, Column, Img, Section, Text } from '../components';
import { TemplateDocumentImage } from './template-document-image';

export interface TemplateDocumentCompletedProps {
  downloadLink: string | null;
  documentName: string;
  assetBaseUrl: string;
  customBody?: string;
}

export const TemplateDocumentCompleted = ({
  downloadLink,
  documentName,
  assetBaseUrl,
  customBody,
}: TemplateDocumentCompletedProps) => {
  const getAssetUrl = (path: string) => {
    return new URL(path, assetBaseUrl).toString();
  };

  return (
    <>
      <TemplateDocumentImage className="mt-6" assetBaseUrl={assetBaseUrl} />

      <Section>
        <Section className="mb-4">
          <Column align="center">
            <Text className="text-base font-semibold text-[#b30000]">
              {/* <Img
                src={getAssetUrl('/static/completed.png')}
                className="-mt-0.5 mr-2 inline h-7 w-7 align-middle"
              /> */}
              <Trans>已完成</Trans>
            </Text>
          </Column>
        </Section>

        <Text className="mb-0 text-center text-lg font-semibold text-[#b30000]">
          {customBody || <Trans>「{documentName}」已由所有簽署人完成簽署</Trans>}
        </Text>

        {downloadLink ? (
          <>
            <Text className="my-1 text-center text-base text-slate-400">
              <Trans>請下載文件以繼續。</Trans>
            </Text>
            <Section className="mb-6 mt-8 text-center">
              <Button
                className="rounded-lg border border-solid border-slate-200 px-4 py-2 text-center text-sm font-medium text-black no-underline"
                href={downloadLink}
              >
                <Img
                  src={getAssetUrl('/static/download.png')}
                  className="mb-0.5 mr-2 inline h-5 w-5 align-middle"
                />
                <Trans>下載</Trans>
              </Button>
            </Section>
          </>
        ) : (
          <Text className="mb-6 mt-3 text-center text-base text-slate-700">
            <Trans>請開啟本郵件的 PDF 附件，查閱已簽署的文件。</Trans>
            <br />
            <Trans>Open the PDF attached to this email to view your signed document.</Trans>
          </Text>
        )}
      </Section>
    </>
  );
};

export default TemplateDocumentCompleted;
