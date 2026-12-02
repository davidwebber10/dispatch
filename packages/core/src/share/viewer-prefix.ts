// The line a shared viewer's message starts with (spec "Viewer source on messages"): the model reads
// it to know who wrote the message, and the echo reads the viewer's name back from it.

const PREFIX_RE = /^\[Shared viewer ([^\]\n]{1,80})\] /;

/** "[Shared viewer <name>] <text>". */
export function viewerMessage(name: string, text: string): string {
  return `[Shared viewer ${name.replace(/[\]\n]/g, '')}] ${text}`;
}

/** The viewer's name from a delivered message (a string, or its first text block); null when it has no prefix. */
export function viewerNameOf(content: unknown): string | null {
  let text: unknown = content;
  if (Array.isArray(content)) text = (content.find((b) => b && typeof b === 'object' && (b as { type?: unknown }).type === 'text') as { text?: unknown } | undefined)?.text;
  if (typeof text !== 'string') return null;
  return PREFIX_RE.exec(text)?.[1] ?? null;
}
