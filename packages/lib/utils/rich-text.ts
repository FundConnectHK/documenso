import { DomUtils, parseDocument } from 'htmlparser2';
import sanitizeHtml from 'sanitize-html';

const contractMarkup: sanitizeHtml.IOptions = {
  allowedTags: [
    'p',
    'br',
    'hr',
    'div',
    'span',
    'strong',
    'b',
    'em',
    'i',
    'u',
    's',
    'del',
    'strike',
    'sub',
    'sup',
    'mark',
    'code',
    'pre',
    'blockquote',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'ul',
    'ol',
    'li',
    'a',
    'table',
    'caption',
    'colgroup',
    'col',
    'thead',
    'tbody',
    'tfoot',
    'tr',
    'th',
    'td',
  ],
  allowedAttributes: {
    a: ['href', 'title'],
    ol: ['start'],
    td: ['colspan', 'rowspan', 'colwidth'],
    th: ['colspan', 'rowspan', 'colwidth'],
  },
  allowedSchemes: ['http', 'https', 'mailto', 'tel'],
  allowProtocolRelative: false,
  nonTextTags: [
    'script',
    'style',
    'textarea',
    'option',
    'xmp',
    'iframe',
    'object',
    'svg',
    'math',
    'template',
    'noscript',
    'button',
  ],
  nestingLimit: 64,
  parseStyleAttributes: false,
};

type TextMark = 'strong' | 'em' | 's' | 'u';

const textMarks = (parent: ReadonlySet<TextMark>, tag: string, style = '') => {
  const marks = new Set(parent);

  if (tag === 'b' || tag === 'strong') {
    marks.add('strong');
  } else if (tag === 'i' || tag === 'em') {
    marks.add('em');
  }

  if (!style) {
    return marks;
  }

  const important = new Set<string>();
  let decoration: string[] = [];

  for (const declaration of style.toLowerCase().split(';')) {
    const colon = declaration.indexOf(':');
    if (colon < 0) {
      continue;
    }

    const property = declaration.slice(0, colon).trim();
    const key = property === 'text-decoration-line' ? 'text-decoration' : property;
    const raw = declaration.slice(colon + 1).trim();
    const value = raw.replace(/!\s*important$/, '').trim();

    if (raw !== value) {
      important.add(key);
    } else if (important.has(key)) {
      continue;
    }

    if (key === 'text-decoration') {
      decoration = value.split(/\s+/);
    } else if (key === 'font-weight') {
      if (/^(?:bold|bolder|[5-9]\d\d|1000)$/.test(value)) {
        marks.add('strong');
      } else if (/^(?:normal|[1-4]\d\d)$/.test(value)) {
        marks.delete('strong');
      }
    } else if (key === 'font-style') {
      if (value === 'italic' || value === 'oblique') {
        marks.add('em');
      } else if (value === 'normal') {
        marks.delete('em');
      }
    }
  }

  if (decoration.includes('line-through')) {
    marks.add('s');
  }
  if (decoration.includes('underline')) {
    marks.add('u');
  }

  return marks;
};

const literalBrace = '<span>{</span>';

// Convert only editor-supported text formatting. The original style never reaches the output.
const cleanContract = (content: string, fill?: (text: string) => string) => {
  if (!/<[a-z][^<>]*\sstyle\s*=/i.test(content)) {
    return sanitizeHtml(content, { ...contractMarkup, textFilter: fill });
  }

  const stack: ReadonlySet<TextMark>[] = [new Set()];

  return sanitizeHtml(content, {
    ...contractMarkup,
    // Apply emphasis at the text level so nested font resets can cancel it.
    transformTags: { b: 'span', strong: 'span', i: 'span', em: 'span' },
    onOpenTag: (tag, attributes) => {
      stack.push(textMarks(stack[stack.length - 1], tag, attributes.style));
    },
    onCloseTag: () => {
      stack.pop();
    },
    textFilter: (text, tag) => {
      const marks = stack[stack.length - 1];
      let result = fill ? fill(text) : text;

      // Keep an existing prefill boundary inside any newly added formatting.
      if (marks.size && tag === 'span' && result === '{') {
        result = literalBrace;
      }

      if (result.trim()) {
        for (const mark of marks) {
          result = `<${mark}>${result}</${mark}>`;
        }
      }

      return result;
    },
  });
};

export const sanitizeRichText = (content: string) => cleanContract(content);

// Tiptap merges plain spans and strips marks inside code. Keep the boundary in
// text while editing and restore the span on save, never in an HTML attribute.
const editorBrace = '{\u2060';

export const toEditorRichText = (content: string) =>
  sanitizeRichText(content).replaceAll(literalBrace, editorBrace);

export const fromEditorRichText = (content: string) =>
  cleanContract(content, (text) => text.replaceAll(editorBrace, literalBrace));

export const parseRichText = (content: string) => parseDocument(sanitizeRichText(content));

export const richTextHasContent = (content: string) =>
  DomUtils.textContent(parseRichText(content))
    .replace(/\u200B/g, '')
    .trim().length > 0;

// textFilter receives escaped HTML. Keep a literal placeholder in prefilled text
// split across nodes so it cannot become a signing control on the next render.
const escapePrefill = (value: string) =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\{\{field:/g, literalBrace + '{field:');

export const fillRichTextTemplate = (
  content: string,
  fieldIds: Record<number, number>,
  displayValues: Record<number, string>,
) =>
  cleanContract(content, (text) =>
    text.replace(/\{\{field:(\d+)(?::(\d+))?\}\}/g, (_, id: string, option?: string) => {
      const oldId = Number(id);
      const value = displayValues[oldId];

      if (value !== undefined) {
        return escapePrefill(value);
      }

      const newId = fieldIds[oldId] ?? oldId;
      return '{{field:' + newId + (option === undefined ? '' : ':' + option) + '}}';
    }),
  );
