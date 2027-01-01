/**
 * Why a guest's request failed, for the sharing device's own log: one line,
 * and nothing of a file's contents, which a parser's message can quote. It can
 * name a folder on this device, so it's never what the guest is told.
 */
export function reasonFor(error: unknown): string {
  if (error instanceof Error && error.name === 'SyntaxError') return error.name;
  const said = error instanceof Error ? error.message : String(error);
  // Names in it can be the guest's: nothing in one starts a line, or reaches a terminal as a control.
  // eslint-disable-next-line no-control-regex
  return said.replace(/[\x00-\x20\x7f-\x9f]+/g, ' ');
}
