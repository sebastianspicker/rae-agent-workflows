/** Transform raw commit bytes without changing trees, identity headers or parent order. */
export interface Target {
  name: string;
  email: string;
}
function asciiFold(value: string): string {
  return value.replace(/[A-Z]/g, (character) => character.toLowerCase());
}
function escapePattern(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A folded Latin-1 pattern for one target's trailer, up to the end of its last visible character. */
function trailerPattern(target: Target): string {
  const name = escapePattern(asciiFold(Buffer.from(target.name).toString("latin1")));
  const email = escapePattern(asciiFold(Buffer.from(target.email).toString("latin1")));
  const whitespace = "[ \\t]*"; // a trailer is one line
  return `co-authored-by:${whitespace}${name}${whitespace}<${email}>${whitespace}`;
}

/** A line that starts like a targeted trailer but goes on is kept; callers report it. */
export function hasExtendedTrailer(message: Buffer, targets: readonly Target[]): boolean {
  const folded = asciiFold(message.toString("latin1"));
  return targets.some((target) =>
    // A bare CR does not end the line: the trailer is neither removed nor alone on it.
    new RegExp(`^${trailerPattern(target)}(?=[^ \\t\\r\\n]|\\r(?!\\n|(?![\\s\\S])))`, "m").test(
      folded,
    ),
  );
}

// Latin-1 text never contains this code point, so it safely marks removal points.
const REMOVED = "\u0100";

export function cleanMessage(message: Buffer, targets: readonly Target[]): Buffer {
  let text = message.toString("latin1");
  let removed = false;
  for (const target of targets) {
    // The trailer must end its line, or text after it would be left behind.
    const pattern = new RegExp(
      `^${REMOVED}*${trailerPattern(target)}(?:\\r?\\n|\\r?(?![\\s\\S]))`,
      "gm",
    );
    const folded = asciiFold(text);
    const pieces: string[] = [];
    let offset = 0;
    for (const match of folded.matchAll(pattern)) {
      pieces.push(text.slice(offset, match.index), REMOVED);
      removed = true;
      offset = match.index + match[0].length;
    }
    pieces.push(text.slice(offset));
    text = pieces.join("");
  }
  // Leave messages without a matching trailer byte-identical.
  if (!removed) return message;
  // Collapse blank lines only where a trailer was removed.
  const junction = new RegExp(`((?:\\r?\\n)*)${REMOVED}+((?:\\r?\\n)*)`, "g");
  text = text.replace(junction, (match, before: string, after: string, offset: number) => {
    // Trailers that ended the message leave at most one line break behind.
    if (offset + match.length === text.length) return before.match(/\r?\n/)?.[0] ?? "";
    // A trailer on the first line must not leave an empty first line behind.
    if (offset === 0 && !before) return "";
    const around = before + after;
    if (!/^(?:\r?\n){3,}$/.test(around)) return around;
    return around.includes("\r\n") ? "\r\n\r\n" : "\n\n";
  });
  return Buffer.from(text, "latin1");
}

export function transformCommit(
  raw: Buffer,
  parents: ReadonlyMap<string, string>,
  targets: readonly Target[],
): { bytes: Buffer; invalidatedSignatures: number } {
  const boundary = raw.indexOf(Buffer.from("\n\n"));
  if (boundary < 0) throw new Error("Malformed commit: missing header separator");
  const originalHeaders = raw.subarray(0, boundary).toString("latin1");
  const originalMessage = raw.subarray(boundary + 2);
  const message = cleanMessage(originalMessage, targets);
  const headers = originalHeaders.replace(
    /^parent ([0-9a-f]+)$/gm,
    (_line: string, oid: string) => {
      const mapped = parents.get(oid);
      if (!mapped)
        throw new Error(
          `Missing parent ${oid}; shallow or incomplete history cannot be transformed`,
        );
      return `parent ${mapped}`;
    },
  );
  if (headers === originalHeaders && message.equals(originalMessage))
    return { bytes: raw, invalidatedSignatures: 0 };
  let invalidatedSignatures = 0;
  const unsigned = headers
    .replace(/^(?:gpgsig(?:-sha256)?|mergetag) [^\n]*(?:\n [^\n]*)*(?:\n|$)/gm, (header) => {
      // A signed tag of a parent that keeps its id is still valid.
      const tagged = /^mergetag object ([0-9a-f]+)\n/.exec(header)?.[1];
      if (tagged && parents.get(tagged) === tagged) return header;
      invalidatedSignatures++;
      return "";
    })
    .replace(/\n$/, "");
  return {
    bytes: Buffer.concat([Buffer.from(`${unsigned}\n\n`, "latin1"), message]),
    invalidatedSignatures,
  };
}
