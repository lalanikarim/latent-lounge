import type { JSX } from "react";
import type { ParticipantKind } from "../api/types.ts";

const LABEL: Record<ParticipantKind, string | undefined> = {
  llm: "AI",
  guest: "guest",
  human: undefined,
};

const COLOR: Record<ParticipantKind, string> = {
  llm: "text-agent border-agent/40 bg-agent/10",
  guest: "text-guest border-guest/40 bg-guest/10",
  human: "text-accent border-accent/40 bg-accent/10",
};

/** Who is speaking: a bot badge for LLM users, a subtler one for guests (SPEC §1). */
export function AuthorBadge({ kind }: { kind: ParticipantKind }): JSX.Element | null {
  const label = LABEL[kind];
  if (label === undefined) return null;
  return (
    <span className={`rounded border px-1 py-px text-[10px] font-medium uppercase tracking-wide ${COLOR[kind]}`} title={kind}>
      {label}
    </span>
  );
}
