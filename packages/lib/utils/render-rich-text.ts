import { Fragment, type ReactNode, createElement } from 'react';

import { parseRichText } from './rich-text';

type RichTextNode = ReturnType<typeof parseRichText>['children'][number];

export type RichTextField = {
  id: string;
  optionIndex?: number;
};

export const renderRichText = (
  content: string,
  renderField: (field: RichTextField) => ReactNode,
) => {
  const renderText = (text: string) => {
    const parts: ReactNode[] = [];
    let offset = 0;

    for (const match of text.matchAll(/\{\{field:([\w-]+)(?::(\d+))?\}\}/g)) {
      const [placeholder, id, option] = match;
      const index = match.index;

      parts.push(text.slice(offset, index));
      parts.push(
        createElement(
          Fragment,
          { key: index },
          renderField({ id, optionIndex: option === undefined ? undefined : Number(option) }),
        ),
      );
      offset = index + placeholder.length;
    }

    return parts.length ? [...parts, text.slice(offset)] : text;
  };

  const renderNode = (node: RichTextNode, key: number): ReactNode => {
    if (node.type === 'text') {
      return renderText(node.data);
    }

    if (node.type !== 'tag') {
      return null;
    }

    const { name, attribs, children } = node;

    if (name === 'br' || name === 'hr' || name === 'col') {
      return createElement(name, { key });
    }

    const props =
      name === 'a'
        ? {
            href: attribs.href,
            title: attribs.title,
            target: attribs.href ? '_blank' : undefined,
            rel: 'noopener noreferrer',
          }
        : name === 'ol'
          ? { start: attribs.start }
          : name === 'th' || name === 'td'
            ? { colSpan: attribs.colspan, rowSpan: attribs.rowspan }
            : {};

    return createElement(name, { key, ...props }, children.map(renderNode));
  };

  return parseRichText(content).children.map(renderNode);
};
