// Identifier generation. Prefixed UUIDs keep ids self-describing in logs and URLs.
import { randomUUID } from "node:crypto";

export type IdPrefix =
  | "p" // participant
  | "c" // conversation
  | "a"; // agent (shares the participant id space; prefix kept for readability)

/** A new prefixed identifier, e.g. `p_2f1c…`. */
export function newId(prefix: IdPrefix): string {
  return `${prefix}_${randomUUID()}`;
}

/** The unordered pair key that identifies a DM between two participants. */
export function dmKeyFor(a: string, b: string): string {
  return [a, b].sort().join("|");
}
