import { render } from '@testing-library/react';
import { Markdown } from '../src/components/Markdown';

describe('Markdown (doc 13 TH9)', () => {
  it('renders agent Markdown inert', () => {
    const source = '# T\n\n<img src=x onerror=alert(1)>\n\n[x](javascript:alert(1)) [ok](https://example.com)\n\n<script>alert(1)</script>\n\ntext <b onmouseover=alert(1)>bold</b>';
    const { container } = render(<Markdown source={source} />);
    expect(container.querySelector('h1')).toHaveTextContent('T');
    expect(container.querySelectorAll('img, script, b, [onerror], [onmouseover]')).toHaveLength(0);
    const hrefs = [...container.querySelectorAll('a')].map((a) => a.getAttribute('href'));
    expect(hrefs.some((h) => h?.toLowerCase().startsWith('javascript:'))).toBe(false);
    expect(hrefs).toContain('https://example.com');
    expect(container.textContent).toContain('<img src=x onerror=alert(1)>'); // shown as text
  });
});

// M6 AC 5: obfuscated schemes and active HTML. Each renders without an executable element, handler or URL.
const HOSTILE = [
  '[x](JaVaScRiPt:alert(1))',
  '[x](java\tscript:alert(1))',
  '[x](&#106;avascript:alert(1))',
  '[x](vbscript:msgbox(1))',
  '[x](data:text/html;base64,PHNjcmlwdD4=)',
  '<svg onload=alert(1)>',
  '<iframe src=//evil.example>',
  '<a href="javascript:alert(1)">a</a>',
  '![i](javascript:alert(1))',
  '<form action=//evil.example><button>go</button></form>',
  '<details open ontoggle=alert(1)>',
  '[x](//evil.example)',
  '<object data=x></object><embed src=x>',
  '[x](  javascript:alert(1))',
];
const SAFE_URL = /^(https?:|mailto:|#|\/(?!\/))/i;

describe('hostile Markdown (M6 AC 5)', () => {
  it.each(HOSTILE)('renders %s inert', (source) => {
    const { container } = render(<Markdown source={`text\n\n${source}\n\nmore`} />);
    const all = [...container.querySelectorAll('*')];
    expect(all.flatMap((el) => [...el.attributes].map((a) => a.name)).filter((n) => n.startsWith('on'))).toEqual([]);
    expect(container.querySelectorAll('script, iframe, svg, form, object, embed, button, details')).toHaveLength(0);
    for (const el of all) {
      for (const attr of ['href', 'src', 'action', 'data', 'xlink:href']) {
        const v = el.getAttribute(attr);
        if (v !== null) expect(v, `${el.tagName} ${attr}`).toMatch(SAFE_URL);
      }
    }
  });
});
