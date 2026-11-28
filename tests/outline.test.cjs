const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const context = {
  module: { exports: {} },
  require: () => ({ Plugin: class {}, Component: class {}, MarkdownView: class {}, MarkdownRenderer: {} })
};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8'), context);
const plugin = context.module.exports;
const entries = (input) => JSON.parse(JSON.stringify(plugin.outlineEntries(input)));
const heading = (text, level, line) => ({ heading: text, level, position: { start: { line } } });

test('missing heading cache produces an empty outline', () => {
  assert.deepEqual(entries(undefined), []);
});
test('source order is authoritative without mutating the cache', () => {
  const cache = [heading('第二章', 1, 10), heading('第一章', 1, 0)];
  assert.deepEqual(entries(cache).map(h => h.line), [0, 10]);
  assert.equal(cache[0].heading, '第二章');
});
test('hierarchy matches the reference: two chapters and three children', () => {
  const cache = [heading('问题', 1, 0), heading('薪资计算', 1, 10),
    heading('公积金', 2, 20), heading('社保', 2, 30), heading('每月到手测算', 2, 40)];
  assert.deepEqual(entries(cache).map(h => h.depth), [0, 0, 1, 1, 1]);
});
test('skipped heading levels create one logical indentation', () => {
  assert.deepEqual(entries([heading('A', 2, 0), heading('B', 5, 1), heading('C', 6, 2)]).map(h => h.depth), [0, 1, 2]);
});
test('returning to a shallower heading removes deeper parents', () => {
  assert.deepEqual(entries([heading('A', 1, 0), heading('B', 3, 1), heading('C', 4, 2), heading('D', 2, 3), heading('E', 1, 4)]).map(h => h.depth), [0, 1, 2, 1, 0]);
});
test('repeated headings retain separate source positions for navigation', () => {
  const result = entries([heading('相同标题', 2, 5), heading('相同标题', 2, 50)]);
  assert.equal(result.length, 2);
  assert.deepEqual(result.map(h => h.line), [5, 50]);
});
test('math and Markdown remain intact for the native renderer', () => {
  const text = '① $\\psi_{\\mathrm{eff}}$ 与 **工作黏度** $\\eta$';
  assert.equal(entries([heading(text, 3, 5)])[0].text, text);
});
test('source restores LaTeX underscores removed from cached headings', () => {
  const original = '有效间隙 $\\psi_{\\mathrm{eff}}$';
  const result = plugin.outlineEntries([heading('有效间隙 $\\psi{\\mathrm{eff}}$', 2, 1)], '\n## ' + original);
  assert.equal(result[0].text, original);
});
test('source heading parsing handles closing hashes and Setext headings', () => {
  const result = plugin.outlineEntries([heading('cached', 1, 0), heading('cached', 2, 2)], '# **标题** $x_1$ ###\n\nSetext $y_2$\n---');
  assert.equal(result[0].text, '**标题** $x_1$');
  assert.equal(result[1].text, 'Setext $y_2$');
});
test('malformed cache entries are rejected', () => {
  assert.deepEqual(entries([{}, heading('bad', 0, 1), heading('bad', 7, 1), heading('bad', 2, -1), heading('bad', 2, 1.5), heading(null, 2, 0)]), []);
});
test('a source heading on line zero remains valid', () => {
  assert.equal(entries([heading('first', 1, 0)])[0].line, 0);
});
test('active heading changes exactly at the source boundary', () => {
  const hs = entries([heading('A', 1, 0), heading('B', 2, 10), heading('C', 1, 20)]);
  assert.equal(plugin.activeHeadingIndex(hs, 9.99), 0);
  assert.equal(plugin.activeHeadingIndex(hs, 10), 1);
  assert.equal(plugin.activeHeadingIndex(hs, 20), 2);
});
test('scrolling past the last heading keeps that heading active', () => {
  assert.equal(plugin.activeHeadingIndex(entries([heading('A', 1, 0), heading('B', 1, 10)]), 1000), 1);
});
test('pixel rounding after navigation keeps the destination active', () => {
  const hs = entries([heading('A', 1, 64), heading('B', 2, 96)]);
  assert.equal(plugin.activeHeadingIndex(hs, 95.99837221920781), 1);
  assert.equal(plugin.activeHeadingIndex(hs, 95.99), 0);
});
test('document start selects the first heading even with frontmatter', () => {
  assert.equal(plugin.activeHeadingIndex(entries([heading('A', 1, 8)]), 0), 0);
});
test('empty or unavailable scroll state has no active item', () => {
  assert.equal(plugin.activeHeadingIndex([], 0), -1);
  assert.equal(plugin.activeHeadingIndex(entries([heading('A', 1, 0)]), NaN), -1);
});
test('the second repeated heading becomes active by source position', () => {
  assert.equal(plugin.activeHeadingIndex(entries([heading('A', 1, 0), heading('A', 1, 20)]), 21), 1);
});
test('note switches invalidate the rendered labels even if headings match', () => {
  const hs = entries([heading('A', 1, 0)]);
  assert.notEqual(plugin.outlineSignature('a.md', hs), plugin.outlineSignature('b.md', hs));
});
test('renaming a heading or changing its source position invalidates labels', () => {
  const a = plugin.outlineSignature('a.md', entries([heading('A', 1, 0)]));
  assert.notEqual(a, plugin.outlineSignature('a.md', entries([heading('B', 1, 0)])));
  assert.notEqual(a, plugin.outlineSignature('a.md', entries([heading('A', 1, 1)])));
});
test('identical input does not request a redundant label rebuild', () => {
  assert.equal(plugin.outlineSignature('a.md', entries([heading('A', 1, 0)])), plugin.outlineSignature('a.md', entries([heading('A', 1, 0)])));
});

test('a wide page uses existing whitespace without moving the body', () => {
  assert.equal(plugin.outlineInset(316, 360, 32), 0);
});

test('a short outline fits the gutter without moving the page', () => {
  const width = plugin.outlinePanelWidth(120, 125);
  assert.equal(width, 120);
  assert.equal(plugin.outlineInset(width + 16, 141, 32), 0);
});

test('long headings keep a readable width and yield to the split pane limit', () => {
  assert.equal(plugin.outlinePanelWidth(300, 125), 220);
  assert.equal(plugin.outlinePanelWidth(300, 253), 253);
  assert.equal(plugin.outlinePanelWidth(180, 24), 180);
});
test('a centered page moves only enough to clear the outline', () => {
  const inset = plugin.outlineInset(316, 250, 32);
  assert.equal(250 + inset / 2, 316);
});
test('a narrow page reflows instead of sacrificing twice the required width', () => {
  const inset = plugin.outlineInset(184, 32, 32);
  assert.equal(inset + 32, 184);
  assert.ok(444 - inset - 64 >= 220);
});
test('collapsed entry needs no extra space with normal editor padding', () => {
  assert.equal(plugin.outlineInset(32, 32, 32), 0);
});
test('page stays beyond the outline across centered and full-width layouts', () => {
  for (const width of [360, 444, 800, 1280, 1800]) {
    for (const maxBody of [300, 764, 1200]) {
      const body = Math.min(maxBody, width - 64);
      const left = (width - body) / 2;
      const edge = Math.min(300, width * .38) + 16;
      const inset = plugin.outlineInset(edge, left, 32);
      const newBody = Math.min(maxBody, width - inset - 64);
      assert.ok(inset + (width - inset - newBody) / 2 >= edge - .01);
    }
  }
});
