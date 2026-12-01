// Web fetch: the first tool with a side effect beyond the chat, so it is also the first real test of
// the approval gate. Two rules shape this file.
//
// 1. **The network is where the secrets are.** An agent can be told — or tricked — into asking for a
//    URL. So the fetcher refuses anything that reaches back into private space: loopback, RFC1918,
//    link-local (and with it the cloud metadata address), CGNAT, reserved and multicast ranges, the
//    IPv6 equivalents, and IPv4 embedded in IPv6. Scheme is http(s) only; credentials in a URL are
//    refused rather than sent.
// 2. **Validation has to cover the address actually connected to.** Checking DNS and then fetching
//    again re-opens the window a rebinding attacker aims at, so resolution happens inside a custom
//    `lookup` that rejects unsafe answers — the socket only ever connects to an address that passed.
import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { defineTool } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";

export const FETCH_TOOL = "fetch_url";

export type FetchLimits = {
  timeoutMs: number;
  maxBytes: number;
  /** Characters of extracted text handed to the model; pages are longer than contexts. */
  maxChars: number;
  maxRedirects: number;
  /**
   * Permit private and loopback targets. Exists for local development and tests against a local
   * server; turning it on in production means an agent can reach internal services, so it is off by
   * default and loud in the logs when enabled.
   */
  allowPrivateNetwork: boolean;
};

export const DEFAULT_FETCH_LIMITS: FetchLimits = {
  timeoutMs: 10_000,
  maxBytes: 2_000_000,
  maxChars: 8_000,
  maxRedirects: 5,
  allowPrivateNetwork: false,
};

/** Why a fetch was refused. Surfaced to the model as a tool error, and to the audit log. */
export class FetchRefused extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(reason);
    this.name = "FetchRefused";
    this.reason = reason;
  }
}

/** The `lookup` contract Node's transports accept, spelled locally because the types do not export it. */
type LookupFn = (hostname: string, options: unknown, callback: (err: NodeJS.ErrnoException | null, address: string, family: number) => void) => void;

/** Host patterns: exact (`docs.example.com`) or subdomain-wildcard (`*.example.com`). */
export function hostMatchesPattern(host: string, pattern: string): boolean {
  const target = host.toLowerCase();
  const rule = pattern.toLowerCase();
  if (rule.startsWith("*.")) {
    const suffix = rule.slice(2);
    return target === suffix || target.endsWith(`.${suffix}`);
  }
  return target === rule;
}

export function hostIsPreapproved(host: string, allowlist: readonly string[]): boolean {
  return allowlist.some((pattern) => hostMatchesPattern(host, pattern));
}

/** True for addresses an agent must not be able to make the server contact. */
export function isBlockedAddress(address: string): boolean {
  const version = net.isIP(address);
  if (version === 4) return isBlockedIPv4(address);
  if (version === 6) return isBlockedIPv6(address);
  // Not an IP literal: a hostname that failed to resolve, or garbage. Refuse rather than guess.
  return true;
}

/**
 * Ranges that stay closed even when private access is switched on. `allowPrivateNetwork` exists so a
 * developer can point an agent at their own services; it must not silently hand over the cloud
 * credential endpoints, which live in link-local space. Multicast, reserved and the unspecified
 * address are never useful fetch targets either.
 */
export function isHardBlockedAddress(address: string): boolean {
  const version = net.isIP(address);
  if (version === 4) {
    const [a = 0, b = 0] = ipv4Parts(address);
    if (a === 169 && b === 254) return true; // link-local, and with it 169.254.169.254
    if (a === 0) return true; // 0.0.0.0/8, including "this host"
    if (a >= 224) return true; // multicast and reserved
  }
  if (version === 6) {
    const value = address.toLowerCase().split("%")[0] ?? "";
    if (value === "::") return true;
    if (/^f[ef]/.test(value)) return true; // fe80::/10 link-local and ff00::/8 multicast
  }
  return false;
}

function ipv4Parts(address: string): number[] {
  return address.split(".").map((part) => Number(part));
}

function isBlockedIPv4(address: string): boolean {
  const [a = 0, b = 0] = ipv4Parts(address);
  const inRange = (prefix: number[], maskBytes: number): boolean =>
    prefix.every((part, index) => ipv4Parts(address)[index] === part) && maskBytes <= 4;

  if (inRange([0], 1)) return true; // this network, including 0.0.0.0
  if (a === 10) return true; // RFC1918
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local, and the cloud metadata address
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 192 && b === 0) return true; // IETF protocol assignments and TEST-NET-1
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51) return true; // TEST-NET-2
  if (a === 203 && b === 0) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast and reserved, including 255.255.255.255
  return false;
}

function isBlockedIPv6(address: string): boolean {
  const value = address.toLowerCase().split("%")[0] ?? "";
  if (value === "::1" || value === "::") return true; // loopback and unspecified
  if (value.startsWith("fe8") || value.startsWith("fe9") || value.startsWith("fea") || value.startsWith("feb")) return true; // link-local fe80::/10
  if (value.startsWith("fc") || value.startsWith("fd")) return true; // unique local fc00::/7
  if (value.startsWith("ff")) return true; // multicast ff00::/8

  // IPv4 embedded in an address, which otherwise slips past every v4 rule.
  const mapped = value.match(/^::ffff:(.+)$/);
  if (mapped?.[1] !== undefined) {
    const embedded = mapped[1];
    if (net.isIP(embedded) === 4) return isBlockedIPv4(embedded);
    // Hex form (::ffff:7f00:1).
    const hex = embedded.split(":");
    if (hex.length === 2) {
      const decimal = hex.map((part) => Number.parseInt(part, 16));
      if (decimal.length === 2) return isBlockedIPv4(`${decimal[0]! >> 8}.${decimal[0]! & 0xff}.${decimal[1]! >> 8}.${decimal[1]! & 0xff}`);
    }
  }
  const sixToFour = value.match(/^2002:([0-9a-f]{1,4}):([0-9a-f]{1,4})/);
  if (sixToFour) {
    const [, high = "", low = ""] = sixToFour;
    const hi = Number.parseInt(high, 16);
    const lo = Number.parseInt(low, 16);
    return isBlockedIPv4(`${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`);
  }
  return false;
}

/** Scheme and shape checks that need no DNS. */
export function parseFetchTarget(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new FetchRefused("that is not a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new FetchRefused(`only http and https can be fetched (got ${url.protocol.replace(":", "")})`);
  }
  if (url.username !== "" || url.password !== "") {
    throw new FetchRefused("URLs carrying credentials are refused");
  }
  return url;
}

/**
 * Resolve a host and refuse it if every answer is unsafe. Returns the chosen address so the caller can
 * note what was contacted; `lookupWithPolicy` uses the same decision for the socket.
 */
export async function resolveHost(hostname: string, limits: FetchLimits): Promise<{ address: string; family: 4 | 6 }> {
  if (net.isIP(hostname)) {
    if (isHardBlockedAddress(hostname)) throw new FetchRefused(`${hostname} is a private or reserved address`);
    if (!limits.allowPrivateNetwork && isBlockedAddress(hostname)) throw new FetchRefused(`${hostname} is a private or reserved address`);
    return { address: hostname, family: net.isIP(hostname) as 4 | 6 };
  }
  let answers: { address: string; family: number }[];
  try {
    answers = await dns.lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new FetchRefused(`${hostname} does not resolve`);
  }
  const safe = answers.filter((answer) => !isHardBlockedAddress(answer.address) && (limits.allowPrivateNetwork || !isBlockedAddress(answer.address)));
  if (safe.length === 0) {
    throw new FetchRefused(limits.allowPrivateNetwork ? `${hostname} does not resolve` : `${hostname} resolves only to private or reserved addresses`);
  }
  const chosen = safe[0]!;
  return { address: chosen.address, family: chosen.family as 4 | 6 };
}

export type FetchedPage = {
  url: string;
  status: number;
  contentType: string;
  title: string;
  text: string;
  truncated: boolean;
};

/**
 * Fetch a URL with every guard on the way: scheme, credentials, resolved address per hop and per
 * resolution, redirect count, response size, total time, and content type.
 */
export async function fetchPage(rawUrl: string, limits: FetchLimits = DEFAULT_FETCH_LIMITS): Promise<FetchedPage> {
  return follow(rawUrl, limits, 0);
}

async function follow(rawUrl: string, limits: FetchLimits, hops: number): Promise<FetchedPage> {
  const url = parseFetchTarget(rawUrl);
  const target = await resolveHost(url.hostname, limits);
  const transport = url.protocol === "https:" ? https : http;

  const response = await new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const request = transport.request(
      {
        protocol: url.protocol,
        hostname: target.address,
        port: url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port),
        path: `${url.pathname}${url.search}`,
        method: "GET",
        // The address was just validated; pin the connection to it and validate every re-resolution.
        lookup: policyLookup(limits),
        servername: net.isIP(url.hostname) === 0 ? url.hostname : undefined,
        headers: { host: url.host, accept: "text/html,text/plain,application/json;q=0.9,*/*;q=0.1", "user-agent": "Latent Lounge/0.0 (fetch tool)" },
        timeout: limits.timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let received = 0;
        const location = res.headers.location;

        // Redirects are answered immediately; the body is not theirs to read.
        if (res.statusCode !== undefined && res.statusCode >= 300 && res.statusCode < 400) {
          res.destroy();
          resolve({ status: res.statusCode ?? 302, headers: res.headers, body: location ?? "" });
          return;
        }
        res.on("data", (chunk: Buffer) => {
          received += chunk.length;
          if (received > limits.maxBytes) {
            res.destroy(new FetchRefused(`response exceeded ${limits.maxBytes} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", reject);
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );

    request.on("timeout", () => request.destroy(new FetchRefused(`timed out after ${limits.timeoutMs} ms`)));
    request.on("error", (error: Error) => reject(error instanceof FetchRefused ? error : new FetchRefused(error.message)));
    request.end();
  });

  if (response.status >= 300 && response.status < 400) {
    if (hops >= limits.maxRedirects) throw new FetchRefused(`more than ${limits.maxRedirects} redirects`);
    const next = new URL(response.body, url); // body holds the Location header for a redirect
    return follow(next.toString(), limits, hops + 1);
  }
  if (response.status >= 400) throw new FetchRefused(`the page returned ${response.status}`);

  const contentType = (response.headers["content-type"] ?? "").split(";")[0] ?? "";
  if (contentType !== "" && !contentType.startsWith("text/") && !contentType.endsWith("+json") && contentType !== "application/json" && contentType !== "application/xml") {
    throw new FetchRefused(`refusing to read ${contentType}`);
  }

  const looksLikeHtml = contentType.includes("html") || /^\s*<(!doctype|html)/i.test(response.body);
  const text = looksLikeHtml ? htmlToText(response.body) : response.body.trim();
  const clipped = text.length > limits.maxChars ? text.slice(0, limits.maxChars).trimEnd() : text;
  if (clipped === "") throw new FetchRefused("the page had no readable text");

  return { url: url.toString(), status: response.status, contentType, title: looksLikeHtml ? htmlTitle(response.body) : "", text: clipped, truncated: clipped.length !== text.length };
}

/**
 * A `lookup` for the transport that refuses unsafe answers. This is what closes the rebinding window:
 * the socket connects to whatever this callback returns, so a host that re-resolves to 127.0.0.1 never
 * gets connected to.
 */
function policyLookup(limits: FetchLimits): LookupFn {
  return (hostname, options, callback) => {
    const wanted = typeof options === "object" && options !== null ? Number((options as { family?: number }).family ?? 0) : Number(options ?? 0);
    void dns
      .lookup(hostname, { all: true, verbatim: true })
      .then((answers) => {
        const safe = answers.filter((answer) => !isHardBlockedAddress(answer.address) && (limits.allowPrivateNetwork || !isBlockedAddress(answer.address)));
        const chosen = wanted === 4 || wanted === 6 ? safe.find((answer) => answer.family === wanted) ?? safe[0] : safe[0];
        if (!chosen) {
          callback(new FetchRefused(`${hostname} resolves only to private or reserved addresses`), "", 0);
          return;
        }
        callback(null, chosen.address, chosen.family);
      })
      .catch((error: unknown) => callback(error instanceof Error ? new FetchRefused(error.message) : new FetchRefused("lookup failed"), "", 0));
  };
}

/** Tags to whitespace, scripts and styles to nothing, then a modest entity pass. */
export function htmlToText(html: string): string {
  const withoutData = html
    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(?:br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section)\s*>/gi, "\n");
  const text = withoutData.replace(/<[^>]*>/g, " ");
  return decodeEntities(text)
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/\n\s*\n\s*/g, "\n\n")
    .trim();
}

export function htmlTitle(html: string): string {
  const match = html.match(/<title[^>]*>([\s\S]{0,300}?)<\/title>/i);
  return match?.[1] === undefined ? "" : decodeEntities(match[1].replace(/\s+/g, " ")).trim();
}

function decodeEntities(value: string): string {
  return value
    .replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp|mdash|ndash|hellip|rsquo|lsquo|ldquo|rdquo);/gi, (entity) => {
      const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "—", ndash: "–", hellip: "…", rsquo: "’", lsquo: "‘", ldquo: "“", rdquo: "”" };
      const body = entity.slice(1, -1).toLowerCase();
      if (body.startsWith("&#x")) return String.fromCodePoint(Number.parseInt(body.slice(3), 16) || 0);
      if (body.startsWith("#")) return String.fromCodePoint(Number.parseInt(body.slice(1), 10) || 0);
      return named[body] ?? entity;
    })
    // A decoded `<` could otherwise re-open a tag in whatever reads this next.
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export type FetchToolDeps = {
  limits: FetchLimits;
  /** Hosts the running agent may read without an approval round trip. */
  allowlistFor(agentId: string): string[];
  agentForConversation(conversationId: string): string | undefined;
};

/**
 * The fetch tool. Approval is decided per call by the gate — a host on the agent's allowlist runs
 * straight through, anything else parks — so this tool never blocks on a human itself.
 */
export function createFetchTool(deps: FetchToolDeps) {
  return defineTool({
    name: FETCH_TOOL,
    description:
      "Read one web page as text. Use it when the answer needs something outside the chat — documentation, an announcement, a page someone linked. Give an http(s) URL. Internal and private addresses are refused, pages you have not been cleared for go to a human for approval, and only the readable text comes back (no images, no scripts). Quote what you read rather than summarising it into something the page did not say.",
    parameters: obj({ url: str({ description: "Absolute http(s) URL to read", maxLength: 2_000 }) }),
    replay: "safe",
    async execute(args) {
      const started = Date.now();
      try {
        const page = await fetchPage(args.url, deps.limits);
        const header = page.title === "" ? `GET ${page.url} (${page.status})` : `${page.title} — GET ${page.url} (${page.status})`;
        return { output: [{ type: "text", text: `${header}\n\n${page.text}${page.truncated ? "\n\n[…truncated]" : ""}` }] };
      } catch (error) {
        const reason = error instanceof FetchRefused ? error.reason : error instanceof Error ? error.message : "fetch failed";
        return { output: [{ type: "text", text: `could not fetch that: ${reason}` }], isError: true, details: { refusedAt: Date.now() - started } };
      }
    },
  });
}

/**
 * Whether a fetch of this URL needs a human. Three cases, deliberately different:
 *
 * - malformed or non-http(s), or an address that is private on its face → **no**: the tool refuses it
 *   outright, and asking a person to approve reaching their own metadata service would only train them
 *   to click through it.
 * - host on the agent's allowlist → **no**.
 * - anything else → **yes**: an unknown host is a decision, not an implementation detail.
 */
export function fetchNeedsApproval(url: string, allowlist: readonly string[], limits: FetchLimits = DEFAULT_FETCH_LIMITS): boolean {
  try {
    const parsed = parseFetchTarget(url);
    if (net.isIP(parsed.hostname) !== 0 && (isHardBlockedAddress(parsed.hostname) || (!limits.allowPrivateNetwork && isBlockedAddress(parsed.hostname)))) return false;
    return !hostIsPreapproved(parsed.hostname, allowlist);
  } catch {
    return false;
  }
}
