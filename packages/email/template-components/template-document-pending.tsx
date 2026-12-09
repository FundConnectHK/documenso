import { Trans } from '@lingui/react/macro';

import { Column, Img, Section, Text } from '../components';
import { getEmailAssetUrl } from '../utils/asset-url';
import { TemplateDocumentImage } from './template-document-image';

export interface TemplateDocumentPendingProps {
  documentName: string;
  assetBaseUrl: string;
}

export const TemplateDocumentPending = ({ documentName, assetBaseUrl }: TemplateDocumentPendingProps) => {
  return (
    <>
      <TemplateDocumentImage className="mt-6" assetBaseUrl={assetBaseUrl} />

      <Section>
        <Section className="mb-4">
          <Column align="center">
            <Text className="text-base font-semibold text-[#b30000]">
              <Img
                src={getEmailAssetUrl(assetBaseUrl, 'static/clock.png')}
                className="-mt-0.5 mr-2 inline h-7 w-7 align-middle"
                alt=""
              />
              <Trans>等待其他人</Trans>
            </Text>
          </Column>
        </Section>

        <Text className="mb-0 text-center text-lg font-semibold text-[#b30000]">
          <Trans>「{documentName}」您已簽署，尚待其他簽署人</Trans>
        </Text>

        <Text className="mx-auto mt-1 mb-6 max-w-[80%] text-center text-base text-muted-foreground">
          <Trans>
            我們仍在等待其他簽署人簽署此文件。
            <br />
            完成後將立即通知您。
          </Trans>
        </Text>
      </Section>
    </>
  );
};

export default TemplateDocumentPending;
