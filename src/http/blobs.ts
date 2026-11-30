// Attachment storage: content-addressed blobs under `DATA_DIR/blobs`, with the type and size decisions
// made here rather than trusted from the client.
//
// Two things drive this file.
//
// 1. **A chat server that accepts uploads is a file host whether it means to be one or not.** So the id is
//    a hash the server computes (clients never name a blob), reads are membership-checked against the
//    message that references it, and content types come from the bytes: a client that labels an executable
//    `image/png` gets a refusal, not a URL the browser will happily render inline later.
// 2. **Content addressing is worth the small complexity.** Identical uploads share one blob, the id doubles
//    as an integrity check, and writing is idempotent — which matters because a client that retries an
//    upload mid-network-failure is normal, not exceptional.
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile, stat } from "node:fs/promises";
import path from "node:path";

export type BlobLimits = {
  maxBytes: number;
  /** Types the sniffer may produce. Anything else is refused, including `application/octet-stream`. */
  allowedTypes: readonly string[];
};

export const DEFAULT_BLOB_LIMITS: BlobLimits = {
  maxBytes: 5 * 1024 * 1024,
  allowedTypes: ["image/png", "image/jpeg", "image/webp", "image/gif", "text/plain", "application/pdf"],
};

/** Why an upload was refused. Surfaced to the client as a 4xx with this reason. */
export class BlobRefused extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(reason);
    this.name = "BlobRefused";
    this.reason = reason;
  }
}

const BLOB_ID = /^sha256:[0-9a-f]{64}$/;

export function isBlobId(value: string): boolean {
  return BLOB_ID.test(value);
}

/**
 * What these bytes actually are, from their leading bytes. The claimed type is only consulted to tell
 * text apart from binary, because "text/plain" has no signature — never to override a real signature.
 */
export function sniffType(bytes: Uint8Array, claimedType: string | undefined): string {
  const starts = (signature: number[], offset = 0): boolean =>
    bytes.length >= offset + signature.length && signature.every((byte, index) => bytes[offset + index] === byte);

  // An empty body has no type to discover, and accepting one only creates a blob nobody can name.
  if (bytes.length === 0) throw new BlobRefused("empty upload");

  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (starts([0x47, 0x49, 0x46, 0x38])) return "image/gif"; // GIF8
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return "image/webp"; // RIFF....WEBP
  if (starts([0x25, 0x50, 0x44, 0x46, 0x2d])) return "application/pdf"; // %PDF-

  // No signature matched. Plain text is the one type without magic bytes, so it gets a stricter check:
  // valid UTF-8, no NULs, and no control characters beyond tab/newline/carriage return.
  const claimsText = claimedType === undefined || claimedType.startsWith("text/");
  if (claimsText && isPlainUtf8(bytes)) return "text/plain";

  throw new BlobRefused(
    `unsupported content type${claimedType === undefined || claimedType === "" ? "" : `: ${claimedType}`}`,
  );
}

function isPlainUtf8(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false;
  for (const byte of bytes.subarray(0, Math.min(bytes.length, 8192))) {
    if (byte === 0) return false;
    const control = byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d;
    if (control) return false;
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

export type StoredBlob = { id: string; contentType: string; sizeBytes: number };

/** Filesystem blob store. Paths are derived from ids, never the other way round. */
export class BlobStore {
  readonly directory: string;
  private readonly limits: BlobLimits;

  constructor(directory: string, limits: BlobLimits = DEFAULT_BLOB_LIMITS) {
    this.directory = directory;
    this.limits = limits;
  }

  /**
   * Accept bytes, decide what they are, and store them. The declared type is advisory: it may narrow the
   * sniff to text, never widen it. Returns the id callers reference from a message.
   */
  async put(bytes: Uint8Array, claimedType: string | undefined): Promise<StoredBlob> {
    if (bytes.length === 0) throw new BlobRefused("empty upload");
    if (bytes.length > this.limits.maxBytes) {
      throw new BlobRefused(`file is larger than ${this.limits.maxBytes} bytes`);
    }
    const contentType = sniffType(bytes, claimedType);
    if (!this.limits.allowedTypes.includes(contentType)) throw new BlobRefused(`unsupported content type: ${contentType}`);

    const id = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    await mkdir(path.dirname(this.pathFor(id)), { recursive: true });
    if (await this.exists(id)) return { id, contentType, sizeBytes: bytes.length };

    // Write-then-rename so a crash mid-write cannot leave a truncated blob at the final path — with content
    // addressing, a corrupt blob would otherwise be permanently identified by a hash it no longer matches.
    const temporary = `${this.pathFor(id)}.${process.pid}.tmp`;
    await writeFile(temporary, bytes);
    await rename(temporary, this.pathFor(id));
    return { id, contentType, sizeBytes: bytes.length };
  }

  async get(id: string): Promise<Buffer | null> {
    if (!isBlobId(id)) return null;
    try {
      return await readFile(this.pathFor(id));
    } catch {
      return null;
    }
  }

  async exists(id: string): Promise<boolean> {
    if (!isBlobId(id)) return false;
    try {
      const info = await stat(this.pathFor(id));
      return info.isFile();
    } catch {
      return false;
    }
  }

  /** Sharded by the first two hex characters so no directory grows without bound. */
  pathFor(id: string): string {
    if (!isBlobId(id)) throw new BlobRefused("malformed attachment id");
    const hex = id.slice("sha256:".length);
    return path.join(this.directory, hex.slice(0, 2), hex);
  }
}
