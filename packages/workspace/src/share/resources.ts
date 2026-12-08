// What a shared document needs to be seen, beyond its own text.
//
// A link to a document gives its guest everything the document shows, for as
// long as the link lasts: the pictures and media it names, the tables it
// embeds, and the folder its pictures are kept in (`Report.assets/` beside
// `Report.md`; a TextBundle keeps its own inside it). Nobody chooses this
// when making the link, and it is worked out from the document as it is now,
// so a picture added later is covered too.
//
// Every path found here is relative to the shared folder and goes through
// `cleanPath`: one that climbs out of the folder, or into `.workspace`, is
// never covered, whatever the document says.

import { cleanPath } from './paths.ts';

/** A document larger than this is not read for what it names. */
export const MAX_DOCUMENT_BYTES = 4 * 1024 * 1024;

const MARKDOWN = /\.(md|markdown|mdown|mkd)$/i;
const BUNDLE = /\.(textbundle|textpack)$/i;

/** Whether `path` is a plain Markdown document (not one inside a TextBundle). */
export function isMarkdownFile(path: string): boolean {
  return MARKDOWN.test(path) && !/\.textbundle\//i.test(path);
}

/** Whether `path` is a TextBundle, a folder holding its text and its own `assets/`. */
export function isTextBundle(path: string): boolean {
  return BUNDLE.test(path);
}

/** The folder beside a plain Markdown file that keeps its pictures: `notes/Report.md` → `notes/Report.assets`. */
export function assetsFolderOf(path: string): string {
  const slash = path.lastIndexOf('/');
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  return `${path.slice(0, slash + 1)}${stem}.assets`;
}

/**
 * The paths `text` (the Markdown of the document at `document`) needs to be
 * seen: images and media, by Markdown, wiki embed or HTML, and the `.table`
 * files it embeds. Each resolved against the document's folder, cleaned, and
 * left out when it is a web address or leaves the shared folder.
 */
export function referencedPaths(document: string, text: string): string[] {
  const folder = document.includes('/') ? document.slice(0, document.lastIndexOf('/')) : '';
  const prose = withoutCode(text);
  const found = new Set<string>();
  const add = (destination: string) => {
    const path = resolve(folder, destination);
    if (path !== null) found.add(path);
  };

  // `![alt](dest "title")` and `![alt](<dest with spaces>)`.
  for (const m of prose.matchAll(/!\[(?:[^\]\\]|\\.)*\]\(\s*(<[^>\n]*>|(?:[^\s()\\]|\\.|\((?:[^\s()\\]|\\.)*\))+)/g)) add(m[1]!);
  // A table embedded by a link whose address says `embed` (SPEC section 10 of .table).
  for (const m of prose.matchAll(/\]\(\s*<?([^\s)>]+)>?/g)) {
    const address = m[1]!;
    if (/[#&]embed(=|&|$)/.test(address) && /\.table$/i.test(fileOf(address))) add(address);
  }
  // `![alt][label]`, `![label][]` and `![label]`, through `[label]: dest`.
  const labels = new Set<string>();
  for (const m of prose.matchAll(/!\[((?:[^\]\\]|\\.)*)\](?:\[((?:[^\]\\]|\\.)*)\])?(?!\()/g)) {
    labels.add(normalLabel(m[2] ? m[2] : m[1]!));
  }
  if (labels.size > 0) {
    for (const m of prose.matchAll(/^ {0,3}\[((?:[^\]\\]|\\.)+)\]:[ \t]*(<[^>\n]*>|\S+)/gm)) {
      if (labels.has(normalLabel(m[1]!))) add(m[2]!);
    }
  }
  // `![[picture.png]]`, `![[picture.png|300]]`.
  for (const m of prose.matchAll(/!\[\[([^\]|#\n]+)(?:[#|][^\]\n]*)?\]\]/g)) add(encodeURI(m[1]!.trim()));
  // HTML: `<img src>`, `<video src poster>`, `<audio src>`, `<source src srcset>`, `<img srcset>`.
  for (const tag of prose.matchAll(/<(img|video|audio|source|track|picture|object|embed)\b[^>]*>/gi)) {
    for (const attr of tag[0].matchAll(/\s(src|poster|data|srcset)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
      const value = decodeEntities(attr[3] ?? attr[4] ?? attr[5] ?? '');
      if (attr[1]!.toLowerCase() === 'srcset') {
        for (const candidate of value.split(',')) add(candidate.trim().split(/\s+/)[0] ?? '');
      } else add(value);
    }
  }
  return [...found];
}

/** The file part of a link destination: before any `#` or `?`. */
function fileOf(destination: string): string {
  return destination.replace(/[#?].*$/, '');
}

/** A destination as a path in the shared folder, or null for a web address, an anchor, or anything outside. */
function resolve(folder: string, raw: string): string | null {
  let destination = raw.trim();
  if (destination.startsWith('<') && destination.endsWith('>')) destination = destination.slice(1, -1).trim();
  destination = destination.replace(/\\(.)/g, '$1');
  // A scheme (`https:`, `data:`, `file:`), an anchor, or a path from the disk's root is not a file in the share.
  if (destination === '' || /^[a-z][a-z0-9+.-]*:/i.test(destination) || /^[#/?]/.test(destination)) return null;
  let path = fileOf(destination);
  try {
    path = decodeURIComponent(path);
  } catch {
    /* kept as written */
  }
  const parts = folder === '' ? [] : folder.split('/');
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(part);
  }
  if (parts.length === 0) return null;
  try {
    return cleanPath(parts.join('/'));
  } catch {
    return null;
  }
}

/** Link labels match without case and with runs of space as one. */
function normalLabel(label: string): string {
  return label.trim().replace(/\s+/g, ' ').toLowerCase();
}

function decodeEntities(value: string): string {
  return value
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** The text with its fenced code blocks and code spans blanked: what is written there shows as code, not as a picture. */
function withoutCode(text: string): string {
  const lines = text.split('\n');
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence === null) {
      if (open) {
        fence = open[1]!;
        lines[i] = '';
      }
    } else {
      if (open && open[1]![0] === fence[0] && open[1]!.length >= fence.length && line.trim() === open[1]) fence = null;
      lines[i] = '';
    }
  }
  return lines.join('\n').replace(/(`+)(?:(?!\1)[\s\S])*?\1/g, '');
}
