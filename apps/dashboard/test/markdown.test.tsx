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
