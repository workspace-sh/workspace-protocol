import { test } from 'node:test';
import assert from 'node:assert/strict';

import { assetsFolderOf, referencedPaths } from '../src/share/resources.ts';

const sorted = (paths: string[]) => [...paths].sort();

test('a document names its pictures and media however they are written', () => {
  const text = [
    '![one](pics/one.png)',
    '![two](<Screenshot 2026-12-08 at 10.00.png> "a title")',
    '![three](Screenshot%202026.png)',
    '![four](./sub/four.jpg?v=2#x)',
    '![five][logo] and ![Logo] and ![six][]',
    '',
    '[logo]: brand/logo.svg',
    '[six]: <six image.png>',
    '[unused]: not-an-image.png',
    '',
    '![[Wiki Pic.png|300]]',
    '<img src="html.png" alt=""> <img srcset="small.png 1x, big.png 2x">',
    "<video src='clip.mp4' poster=poster.jpg></video> <audio src=\"a&amp;b.m4a\"></audio>",
    '[Budget](Budget.table#embed) [not embedded](Other.table) [a page](notes.md)',
  ].join('\n');
  assert.deepEqual(
    sorted(referencedPaths('docs/plan.md', text)),
    sorted([
      'docs/pics/one.png',
      'docs/Screenshot 2026-12-08 at 10.00.png',
      'docs/Screenshot 2026.png',
      'docs/sub/four.jpg',
      'docs/brand/logo.svg',
      'docs/six image.png',
      'docs/Wiki Pic.png',
      'docs/html.png',
      'docs/small.png',
      'docs/big.png',
      'docs/clip.mp4',
      'docs/poster.jpg',
      'docs/a&b.m4a',
      'docs/Budget.table',
    ]),
  );
});

test('a document can name what is beside its folder, but never outside the shared folder or in .workspace', () => {
  const text = [
    '![up](../shared/up.png)',
    '![out](../../out.png)',
    '![keys](../.workspace/keys)',
    '![abs](/etc/passwd)',
    '![web](https://example.com/a.png) ![data](data:image/png;base64,AAAA) ![file](file:///etc/passwd)',
    '![anchor](#top)',
  ].join('\n');
  assert.deepEqual(referencedPaths('docs/plan.md', text), ['shared/up.png']);
  assert.deepEqual(referencedPaths('plan.md', '![x](../x.png)'), []);
});

test('what is written as code is not a picture', () => {
  const text = ['```', '![in fence](fenced.png)', '```', 'Use `![span](span.png)` to add one.', '![real](real.png)'].join('\n');
  assert.deepEqual(referencedPaths('plan.md', text), ['real.png']);
});

test("a TextBundle's pictures resolve inside it", () => {
  assert.deepEqual(referencedPaths('Plan.textbundle/text.md', '![a](assets/a.png)'), ['Plan.textbundle/assets/a.png']);
});

test('a Markdown file keeps its pictures in a folder beside it', () => {
  assert.equal(assetsFolderOf('notes/Report.md'), 'notes/Report.assets');
  assert.equal(assetsFolderOf('Report.markdown'), 'Report.assets');
});
