import { createElement } from 'react';

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import { renderRichText } from './render-rich-text';
import { fillRichTextTemplate, fromEditorRichText, sanitizeRichText, toEditorRichText } from './rich-text';
import { isRichTextContentMeaningful } from './rich-text-signing';

const render = (html: string, field = ({ id }: { id: string }) => '[' + id + ']') =>
  renderToStaticMarkup(createElement('div', null, renderRichText(html, field)));

describe('contract rich text', () => {
  it('keeps contract structure, formatting, table spans and ordinary links', () => {
    const content =
      '<h2>協議</h2><ol start="2"><li><u>姓名</u><br>日期</li></ol>' +
      '<table><tbody><tr><th colspan="2">雙方</th></tr></tbody></table>' +
      '<p><a href="https://example.test/terms">A &amp; B</a></p>';
    const clean = sanitizeRichText(content);

    expect(sanitizeRichText(clean)).toBe(clean);
    const html = render(clean);
    expect(html).toContain('<h2>協議</h2><ol start="2"><li><u>姓名</u><br/>日期</li></ol>');
    expect(html).toContain('<th colSpan="2">雙方</th>');
    expect(html).toContain('href="https://example.test/terms"');
    expect(html).toContain('A &amp; B');
  });

  it('preserves fee changes and supported emphasis without keeping CSS', () => {
    const clean = sanitizeRichText(
      '<p><span style="text-decoration: line-through; display:none">50%</span> 30%</p>' +
        '<p style="font-weight:700; color:red"><span style="font-style:italic; text-decoration-line:underline">New</span> fee</p>',
    );

    expect(clean).toContain('<span><s>50%</s></span> 30%');
    expect(clean).toContain('<u><em><strong>New</strong></em></u>');
    expect(clean).toContain('<strong> fee</strong>');
    expect(clean).not.toContain('style=');
    expect(sanitizeRichText(clean)).toBe(clean);
    expect(render(clean)).toContain('<s>50%</s>');
  });

  it('respects replaced and important declarations when formatting contract amounts', () => {
    const clean = sanitizeRichText(
      '<p style="text-decoration:line-through; text-decoration:none">50%</p>' +
        '<p style="text-decoration:underline !important; text-decoration-line:line-through">30%</p>',
    );

    expect(clean).toBe('<p>50%</p><p><u>30%</u></p>');
  });

  it('respects normal weight and style inside formatted pasted text', () => {
    const clean = sanitizeRichText(
      '<b>old <span style="font-weight:400">plain</span> bold</b>' +
        '<i style="font-style:normal">regular</i><b style="font-weight:normal">normal</b>',
    );

    expect(clean).toContain('<strong>old </strong><span>plain</span><strong> bold</strong>');
    expect(clean).toContain('<span>regular</span><span>normal</span>');
  });

  it('uses a separate tab for valid terms links without accepting author targets', () => {
    const html = render('<a href="/terms" target="other" rel="opener">Terms</a>');

    expect(html).toContain('href="/terms"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).not.toContain('other');
    expect(render('<a href="//example.test" target="_blank">Terms</a>')).not.toContain('target=');
  });

  it('discards active content and author-provided controls, even without fields', () => {
    const content =
      '<p id="subject" class="hidden" style="display:none" onfocus="">甲方</p>' +
      '<script type="application/json">{}</script><style>p {color:red}</style>' +
      '<button data-rich-text-sign-field="7">example</button><img alt="example">' +
      '<iframe></iframe><svg><title>example</title></svg><math></math>';

    expect(sanitizeRichText(content)).toBe('<p>甲方</p>');
    expect(render(content)).toBe('<div><p>甲方</p></div>');
  });

  it('drops non-document URL schemes and network-path references', () => {
    for (const url of ['data:text/plain,example', 'file:///example', '//example.test/path']) {
      const clean = sanitizeRichText('<p><a href="' + url + '">terms</a></p>');

      expect(clean).toBe('<p><a>terms</a></p>');
    }
  });

  it('only resolves fields in visible text nodes', () => {
    const field = vi.fn(() => '签署');
    const content =
      '<p title="{{field:7}}"><a title="{{field:8}}">A</a></p>' +
      '<button>{{field:11}}</button><p>{{field:ab_C-1:0}} {{field:12}}</p>';

    expect(render(content, field)).toContain('<p>签署 签署</p>');
    expect(field.mock.calls).toEqual([
      [{ id: 'ab_C-1', optionIndex: 0 }],
      [{ id: '12', optionIndex: undefined }],
    ]);
  });

  it('renders labels, typed signatures and custom values as text', () => {
    const label = '陳 <b>小明</b> & Co.';
    expect(render('<p>{{field:7}}</p>', () => label)).toBe(
      '<div><p>陳 &lt;b&gt;小明&lt;/b&gt; &amp; Co.</p></div>',
    );
  });

  it('maps template field IDs without expanding values inside attributes', () => {
    const content =
      '<p><a title="{{field:1}}">terms</a></p><p>{{field:1}} {{field:2:0}} {{field:3}}</p>';
    const filled = fillRichTextTemplate(content, { 2: 42 }, { 1: 'A & B <b>Ltd.</b>' });

    expect(filled).toBe(
      '<p><a title="{{field:1}}">terms</a></p><p>A &amp; B &lt;b&gt;Ltd.&lt;/b&gt; {{field:42:0}} {{field:3}}</p>',
    );
    expect(render(filled)).toContain('A &amp; B &lt;b&gt;Ltd.&lt;/b&gt; [42] [3]');
  });

  it('keeps placeholder-looking prefill text literal on a subsequent render', () => {
    const filled = fillRichTextTemplate('<p>{{field:1}}</p>', {}, { 1: '{{field:22}}' });
    const field = vi.fn(() => '签署');

    expect(render(sanitizeRichText(filled), field)).toContain('<span>{</span>{field:22}}');
    expect(field).not.toHaveBeenCalled();
  });

  it.each(['p', 'strong', 'code', 'pre'])(
    'keeps prefilled placeholders literal after the editor drops spans in %s',
    (tag) => {
      const template = '<' + tag + '>{{field:1}} {{field:2:0}}</' + tag + '>';
      const filled = fillRichTextTemplate(template, { 2: 42 }, { 1: '{{field:22}}' });
      const field = vi.fn(() => 'signed');

      const edited = toEditorRichText(filled).replace(/<\/?span>/g, '');
      const saved = fromEditorRichText(edited);
      expect(saved).not.toContain('\u2060');
      expect(render(saved, field)).toContain('<span>{</span>{field:22}} signed');
      expect(field.mock.calls).toEqual([[{ id: '42', optionIndex: 0 }]]);
      expect(fromEditorRichText(toEditorRichText(saved))).toBe(saved);
    },
  );

  it('keeps existing literal boundaries when a styled parent is converted to tags', () => {
    const content = '<b style="text-decoration:line-through"><span>{</span>{field:22}}</b>';
    const edited = toEditorRichText(content).replace(/<[^>]+>/g, '');
    const field = vi.fn(() => 'signed');

    expect(render(fromEditorRichText(edited), field)).toContain('<span>{</span>{field:22}}');
    expect(field).not.toHaveBeenCalled();
  });

  it('keeps emphasis when filling a template without changing link attributes', () => {
    const template = '<p style="text-decoration:line-through">{{field:1}} {{field:2}}</p>';
    const filled = fillRichTextTemplate(template, { 2: 42 }, { 1: 'A & B' });

    expect(render(filled)).toContain('<s>A &amp; B [42]</s>');
    const link = '<a title="{\u2060{field:1}}">Link</a>';
    expect(fromEditorRichText(link)).toBe(link);
  });

  it('ignores removed content when deciding whether to use the PDF fallback', () => {
    expect(isRichTextContentMeaningful('<style>p {color:red}</style><p>&nbsp;&#8203;</p>')).toBe(false);
    expect(isRichTextContentMeaningful('<p>{{field:12}}</p>')).toBe(true);
  });
});
