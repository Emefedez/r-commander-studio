const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const window = { katex: require('katex') };
vm.runInNewContext(fs.readFileSync(require.resolve('../renderer/markdown-preview'), 'utf8'), { window });
const render = source => window.StudioMarkdownPreview.renderMarkdown(source).html;

test('a pasted piecewise function keeps its rows, relation signs and text spacing', () => {
  const cases = String.raw`$$
F(x) = \\begin{cases}
0 & \text{if } x <= 0 \\\\
1 & \text{if } x >= 1
\\end{cases}
$$`;
  const html = render(cases);
  assert.match(html, /<mtable/);
  assert.equal((html.match(/<mtr>/g) || []).length, 2);
  assert.match(html, /<mo>≤<\/mo>/);
  assert.match(html, /<mo>≥<\/mo>/);
  assert.match(html, /<mtext>if[\s\u00a0]/);
});

test('inline and display delimiters accept single and doubled backslashes', () => {
  for (const [open, close] of [['$', '$'], ['$$', '$$'], ...['\\', '\\\\'].flatMap(s => [[s + '(', s + ')'], [s + '[', s + ']']])]) {
    const html = render('Before ' + open + 'x<=2' + close + ' after');
    assert.match(html, /Before <span class="md-math"/);
    assert.match(html, /<mo>≤<\/mo>/);
    assert.match(html, /<\/span> after/);
  }
  assert.match(render(String.raw`\\[
x >= 4
\\]`), /<math[^>]*display="block"/);
});

test('normal matrices retain row breaks and code and prose retain literal operators', () => {
  const html = render(String.raw`$$\begin{matrix}a \\beta\end{matrix}$$`);
  assert.equal((html.match(/<mtr>/g) || []).length, 2);
  assert.match(render('prose <= 2 and `$x >= 2$`'), /prose &lt;= 2 and <code>\$x &gt;= 2\$<\/code>/);
  assert.match(render('$\\text{a <= b}$'), /a[^<]*&lt;=/);
});
