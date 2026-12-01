import { REMOVED_BODY } from "../store/index.ts";
import type { Conversation, Message } from "../store/entities.ts";

/** A conversation as an exporter needs it: identity plus a human-readable title. */
export type ExportTarget = {
  conversation: Pick<Conversation, "id" | "kind" | "createdAt">;
  /** Room name, or the resolved counterparty for a DM — the caller knows which, this module does not guess. */
  title: string;
  participants: readonly { displayName: string; kind: string }[];
};

export type ExportOptions = {
  /** Who asked, recorded in the file so an exported transcript is attributable. */
  exportedBy?: string | undefined;
  /**
   * The reader was not a member of this conversation. Recorded in the file itself, so a transcript that
   * leaves this server carries how it was obtained — a DM export an admin peeked at must not be
   * indistinguishable from one a participant exported.
   */
  adminPeek?: boolean | undefined;
  /** Injectable so tests are deterministic; defaults to now. */
  exportedAt?: Date;
};

/** Largest transcript one export will assemble. Beyond this the caller is pointed at the paged API. */
export const EXPORT_MESSAGE_CEILING = 20_000;

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** `2026-11-30 22:22:31 (Mon)` — one timestamp format everywhere, so exports sort and diff cleanly. */
function stamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number): string => String(n).padStart(2, "0");
  const day = `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
  const time = `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
  return `${day} ${time} (${WEEKDAYS[date.getUTCDay()]})`;
}

/** Bytes in the units a human reads, not 1024-based guesses. */
function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

/**
 * Quote a value as a YAML double-quoted scalar.
 *
 * Escaping the quote alone is not enough: display names and room names are user input, and one
 * containing a newline would close the scalar early and write raw lines into the front matter — a name
 * like `x"\nadmin: true` forges fields in the exported document. So newlines, tabs and every other C0
 * control get escaped too, in that order (backslash first, or the escapes escape themselves).
 */
function yamlString(value: string): string {
  let out = "";
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (char === "\\") out += "\\\\";
    else if (char === '"') out += '\\"';
    else if (code === 0x0a) out += "\\n";
    else if (code === 0x0d) out += "\\r";
    else if (code === 0x09) out += "\\t";
    else if (code < 0x20) out += `\\u${code.toString(16).padStart(4, "0")}`;
    else out += char;
  }
  return `"${out}"`;
}

/**
 * Title as it appears in the document body: whitespace collapsed so a name containing a newline cannot
 * write extra lines (or a second heading) into the transcript. The front matter keeps the exact value,
 * escaped; the filename is slugged separately.
 */
function plainTitle(title: string): string {
  const flat = title.replace(/\s+/g, " ").trim();
  return flat === "" ? "conversation" : flat;
}

/**
 * Render one message.
 *
 * Removed messages arrive here already redacted: the store's single hydration path overwrites the body
 * with `REMOVED_BODY` for every reader — history pages, SSE replay, agent context, and therefore this
 * export too. That is worth knowing when changing either side, because an exporter that reached past
 * hydration for "the real text" would turn a file meant to be forwarded into a way around moderation.
 */
function renderMessage(message: Message): string {
  const header = `## ${message.authorName} · ${message.authorKind} — ${stamp(message.createdAt)} · #${message.id}`;
  const notes: string[] = [];
  // Marked in the transcript because an export is how someone later reconstructs why an agent did
  // something, and "who was entitled to tell it that" is part of that answer.
  if (message.authority === "operator") notes.push("**operator directive** — signed with the admin credential");
  if (message.replyTo !== null && message.replyTo !== undefined) notes.push(`↳ in reply to #${message.replyTo}`);

  let body: string;
  if (message.removal !== null) {
    const reason = message.removal.reason === "" ? "" : ` — “${message.removal.reason}”`;
    body = [
      `> **${REMOVED_BODY}** this message was removed from the conversation.`,
      `> Removed by ${message.removal.removedByName} at ${stamp(message.removal.removedAt)}${reason}`,
    ].join("\n> ");
  } else {
    // Bodies are markdown in the client too, so they are written verbatim: silently escaping a body
    // would corrupt code samples and any markdown the participant actually typed.
    body = message.body.trimEnd();
  }

  const attachments = message.attachments.map(
    (attachment) =>
      `- 📎 ${attachment.contentType} · ${humanSize(attachment.sizeBytes)} — [/attachments/${attachment.id}](/attachments/${attachment.id})`,
  );

  return [header, ...notes, "", body, ...(attachments.length > 0 ? ["", "**Attachments**", ...attachments] : [])].join("\n");
}

/** Markdown transcript of one conversation. */
export function conversationMarkdown(target: ExportTarget, messages: readonly Message[], options: ExportOptions = {}): string {
  const at = options.exportedAt ?? new Date();
  const kind = target.conversation.kind === "room" ? "room" : "direct message";
  const heading = plainTitle(target.title);
  const lines = [
    "---",
    `title: ${yamlString(target.title)}`,
    `kind: ${kind}`,
    `id: ${target.conversation.id}`,
    `messages: ${messages.length}${messages.length >= EXPORT_MESSAGE_CEILING ? "+" : ""}`,
    `participants: [${target.participants.map((p) => yamlString(`${p.displayName} (${p.kind})`)).join(", ")}]`,
    `exported: ${at.toISOString()}`,
    ...(options.exportedBy === undefined ? [] : [`exported_by: ${yamlString(options.exportedBy)}`]),
    ...(options.adminPeek === true ? ["admin_peek: true"] : []),
    "---",
    "",
    `# ${heading}`,
    "",
    `*${kind} \`${target.conversation.id}\` · created ${stamp(target.conversation.createdAt)} · ${messages.length} message${messages.length === 1 ? "" : "s"}*`,
    ...(options.adminPeek === true
      ? ["", "> **Read by an admin who is not a member of this conversation.** The access is in the server log."]
      : []),
    "",
  ];

  if (messages.length === 0) {
    lines.push("_No messages._", "");
  } else {
    for (const message of messages) {
      lines.push(renderMessage(message), "");
    }
  }
  return lines.join("\n");
}

/**
 * Attachment filename, ASCII-only and header-safe.
 *
 * Room names are user input, so this is also the defense against a room called
 * `x"; filename="evil.sh` smuggling directives into `Content-Disposition`. Anything that is not a letter,
 * digit, dash or underscore becomes a dash; empty results fall back to the conversation id.
 */
export function exportFileName(title: string, conversationId: string, exportedAt: Date = new Date()): string {
  const slug = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  const day = exportedAt.toISOString().slice(0, 10);
  return `${slug === "" ? conversationId : slug}-${day}.md`;
}
