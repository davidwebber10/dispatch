// Nested parts inside a presence item (share pointer precision, owner 2026-12-01: "if someone expands a
// tool call it probably needs to show for everyone else that their cursor is nested inside the tool
// call"). The owner's chat and the share viewer page draw the same timeline components, and those
// components mark their parts with the attributes below, so both pages carry the same names:
//
//   data-share-part="tool:<id>"          a tool call row (header and shelf)
//   data-share-part="tool:<id>:input"    the shelf's Input text      (also :output, :view)
//   data-share-toggle                    the header that opens and closes the part it heads
//   data-share-open="<part> <part>"      a control that shows those parts (a shelf tab)
//   data-share-md                        a Markdown body; its block n is the path entry `md:<m>.<n>`
//
// Names use the protocol's part alphabet (letters, digits, _ . : -); a name with anything else is not
// drawn, so a pointer there falls back to the item.

export const PART_ATTR = 'data-share-part';
export const TOGGLE_ATTR = 'data-share-toggle';
export const OPEN_ATTR = 'data-share-open';
export const MD_ATTR = 'data-share-md';

const PART_RE = /^[A-Za-z0-9_.:-]{1,160}$/;

/** A part name (`tool:<id>`, `tool:<id>:output`), or undefined when the id has characters a name cannot hold. */
export function partName(kind: string, id: string | undefined, sub?: string): string | undefined {
  if (!id) return undefined;
  const name = sub ? `${kind}:${id}:${sub}` : `${kind}:${id}`;
  return PART_RE.test(name) ? name : undefined;
}

/** The attribute that marks a part (nothing for no name). */
export function partAttr(name: string | undefined): { 'data-share-part'?: string } {
  return name ? { [PART_ATTR]: name } : {};
}

/** The attribute of a control that shows these parts (a shelf tab). */
export function openAttr(...names: (string | undefined)[]): { 'data-share-open'?: string } {
  const list = names.filter((n): n is string => !!n);
  return list.length ? { [OPEN_ATTR]: list.join(' ') } : {};
}

/** The path entry of a Markdown block: block `n` of the `m`-th Markdown body in the scope. */
export function mdEntry(m: number, n: number): string {
  return `md:${m}.${n}`;
}

export function parseMdEntry(entry: string): { m: number; n: number } | null {
  const x = /^md:(\d{1,4})\.(\d{1,5})$/.exec(entry);
  return x ? { m: Number(x[1]), n: Number(x[2]) } : null;
}

/** What a hidden part is, in a few words for the marker ("in output"). */
export function partLabel(entry: string): string {
  if (entry.startsWith('md:')) return 'in text';
  const sub = /^tool:.+:(input|output|view)$/.exec(entry)?.[1];
  if (sub === 'input') return 'in input';
  if (sub === 'output') return 'in output';
  if (sub === 'view') return 'in details';
  if (entry.startsWith('tool:')) return 'in a tool call';
  return 'inside';
}
