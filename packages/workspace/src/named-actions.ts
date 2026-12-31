// Which document an action file belongs to, whether that document names it, and
// whether the file can still be read. A change that takes a named action away
// is held for the person (files.ts) rather than shared or undone.
//
// An action is `actions/<id>.edn` in its document's assets folder: `Name.assets/`
// beside a plain Markdown file, `assets/` in a TextBundle. The text names it in
// a `kept` marker (`docs/actions/in-files.md`). A TextPack keeps its actions
// inside one file, so they aren't looked at here.

/** The action an action file holds, and where its document may be, or null for any other file. */
export function actionFileOf(path: string): { id: string; documents: string[] | { textIn: string } } | null {
  const bundled = /^(.*\.textbundle)\/assets\/actions\/(.+)\.edn$/i.exec(path);
  if (bundled) return { id: bundled[2]!, documents: { textIn: bundled[1]! } };
  const beside = /^(.*)\.assets\/actions\/(.+)\.edn$/.exec(path);
  if (beside === null) return null;
  return { id: beside[2]!, documents: ['.md', '.markdown', '.mdx'].map((extension) => `${beside[1]}${extension}`) };
}

/** The text with its code taken out: what is written in code is about actions, and names none. */
function withoutCode(text: string): string {
  const kept: string[] = [];
  let fence: string | null = null;
  for (const line of text.split('\n')) {
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence !== null) {
      if (mark !== undefined && mark[0] === fence[0] && mark.length >= fence.length && line.trim() === mark) fence = null;
    } else if (mark !== undefined) fence = mark;
    else kept.push(line.replace(/(`+)(?:(?!\1)[\s\S])+?\1/g, ''));
  }
  return kept.join('\n');
}

/**
 * Whether `text` needs the file of the action `id`: it has a marker for it, and
 * doesn't itself define it (one written in the text is used over the file).
 */
export function namesAction(text: string, id: string): boolean {
  const plain = withoutCode(text);
  const written = new RegExp(`:id\\s+:${id.replace(/[.\\/]/g, '\\$&')}(?![A-Za-z0-9_./-])`);
  for (const block of plain.matchAll(/<!--action\s[\s\S]*?-->/g)) if (written.test(block[0])) return false;
  for (const marker of plain.matchAll(/<!--\[kept(?:\/end)? ([^\s\]]+)/g)) if (marker[1] === id) return true;
  return false;
}

/**
 * Whether an action file's content can be read at all: UTF-8, holding one EDN
 * map with its brackets and strings closed. Says nothing of whether the action
 * in it is a good one: the engine says that, with the file there to look at.
 */
export function isReadableAction(bytes: Uint8Array): boolean {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return false;
  }
  const open: string[] = [];
  let maps = 0;
  for (let at = 0; at < text.length; at++) {
    const c = text[at]!;
    if (c === ';') {
      const end = text.indexOf('\n', at);
      at = end === -1 ? text.length : end;
      continue;
    }
    if (/[\s,]/.test(c)) continue;
    if (open.length === 0) {
      if (c !== '{' || maps > 0) return false;
      maps++;
    }
    if (c === '"') {
      for (at++; at < text.length && text[at] !== '"'; at++) if (text[at] === '\\') at++;
      if (at >= text.length) return false;
    } else if (c === '\\') at++;
    else if (c === '{' || c === '(' || c === '[') open.push(c === '{' ? '}' : c === '(' ? ')' : ']');
    else if (c === '}' || c === ')' || c === ']') {
      if (open.pop() !== c) return false;
    }
  }
  return maps === 1 && open.length === 0;
}
