/**
 * The one home for the CommonMark code-fence line decision the playbook
 * ratchets share (STD-DESIGN-NO-REIMPLEMENT). A leaf module: it imports
 * nothing, so a ratchet can use it without pulling in another ratchet.
 */

/** A CommonMark fence line, optionally inside blockquote prefixes. */
const FENCE_RE = /^\s*(?:>\s*)*(`{3,}|~{3,})(.*)$/;

/** The marker that opened the current fence. */
export interface OpenFence {
  char: string;
  len: number;
}

/** What one line does to fence structure; `inner` is a non-closing marker inside an open fence. */
export type FenceStep = { kind: "open"; fence: OpenFence; info: string } | { kind: "close" | "inner" | "text" };

export function fenceStep(line: string, open: OpenFence | null): FenceStep {
  const fm = FENCE_RE.exec(line);
  if (!fm) return { kind: "text" };
  const marker = fm[1];
  const rest = fm[2].trim();
  if (open) return { kind: marker[0] === open.char && marker.length >= open.len && rest === "" ? "close" : "inner" };
  if (marker[0] === "`" && rest.includes("`")) return { kind: "text" };
  return { kind: "open", fence: { char: marker[0], len: marker.length }, info: (rest.split(/\s+/)[0] ?? "").toLowerCase() };
}
