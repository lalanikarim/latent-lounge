// Model catalog for LLM participants. Any model served over an OpenAI-compatible API is
// supported: one pi-ai provider per distinct (baseUrl, apiKeyRef) pair, `openai-completions`
// wire protocol, no provider-specific code paths anywhere else (SPEC §6).
import { createModels, createProvider, type Models, type ProviderStreams } from "@earendil-works/pi-ai";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import type { AgentConfig } from "../store/index.ts";

/** A model id may contain `/`; provider ids we mint are safe for that. */
export const PROVIDER_PREFIX = "ll";

/**
 * pi-ai requires a non-empty key; keyless local servers accept any placeholder.
 *
 * `PROVIDER_PREFIX` is storage, not cosmetics: ids are `<prefix>_<hash of baseUrl|apiKeyRef>` and appear in
 * durable agent snapshots and in every assistant entry's model block — including as part of pi-ai's
 * `provider/modelId` registry keys. Changing it re-keys all of that, which is what the prefix used to be `mc`
 * until `scripts/migrate-legacy-names.mjs` rewrote existing rows alongside this change. A deployment older
 * than that script must run it before starting this build, or old snapshots will cite provider ids nothing
 * registers.
 */
export const LOCAL_PLACEHOLDER_KEY = "latentlounge-local";

const DEFAULT_CONTEXT_WINDOW = 128_000;
const DEFAULT_MAX_TOKENS = 8_192;

type CredentialResolver = (ref: string | null) => string | undefined;

/** Default resolver: `apiKeyRef` names an environment variable holding the key. */
export const envCredentialResolver = (env: Record<string, string | undefined> = process.env): CredentialResolver => {
  return (ref) => (ref === null ? undefined : env[ref]);
};

/** Stable provider id for one endpoint + credential pair. */
export function providerIdFor(baseUrl: string, apiKeyRef: string | null): string {
  const key = `${baseUrl}|${apiKeyRef ?? "-"}`;
  let hash = 2166136261;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${PROVIDER_PREFIX}_${(hash >>> 0).toString(36)}`;
}

function streamFor(): ProviderStreams {
  const impl = (api: string) => {
    const provider = getApiProvider(api);
    if (!provider) throw new Error(`no pi-ai implementation registered for api ${api}`);
    return provider;
  };
  return {
    stream: (model, context, options) => impl(model.api).stream(model, context, options),
    streamSimple: (model, context, options) => impl(model.api).streamSimple(model, context, options),
  };
}

/**
 * Build the pi-ai catalog from agent configs. Every agent's endpoint is registered; agents that
 * share an endpoint and credential share a provider entry.
 */
export function buildModelCatalog(agents: readonly AgentConfig[], resolveCredential: CredentialResolver = envCredentialResolver()): Models {
  const models = createModels();
  const byProvider = new Map<string, { baseUrl: string; apiKey: string | undefined; modelIds: Set<string> }>();

  for (const agent of agents) {
    const id = providerIdFor(agent.baseUrl, agent.apiKeyRef);
    const entry = byProvider.get(id) ?? { baseUrl: agent.baseUrl, apiKey: resolveCredential(agent.apiKeyRef), modelIds: new Set<string>() };
    entry.modelIds.add(agent.modelId);
    byProvider.set(id, entry);
  }

  for (const [id, entry] of byProvider) {
    // An unset credential means a local server: send the placeholder so the client is configured.
    const apiKey = entry.apiKey && entry.apiKey.length > 0 ? entry.apiKey : LOCAL_PLACEHOLDER_KEY;
    models.setProvider(
      createProvider({
        id,
        name: `Latent Lounge endpoint ${entry.baseUrl}`,
        baseUrl: entry.baseUrl,
        auth: {
          apiKey: {
            name: `API key for ${entry.baseUrl}`,
            // pi-ai's auth contract expects promises; nothing asynchronous to do here.
            check: () => Promise.resolve({ type: "api_key" as const, source: "latentlounge" }),
            resolve: () => Promise.resolve({ auth: { apiKey }, source: "latentlounge" }),
          },
        },
        models: [...entry.modelIds].map((modelId) => ({
          id: modelId,
          name: modelId,
          provider: id,
          baseUrl: entry.baseUrl,
          api: "openai-completions",
          reasoning: false,
          input: ["text"] as const,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: DEFAULT_CONTEXT_WINDOW,
          maxTokens: DEFAULT_MAX_TOKENS,
        })),
        api: streamFor(),
      }),
    );
  }
  return models;
}

export type DiscoveredModel = { id: string; loaded: boolean };

/** `GET {baseUrl}/models` — endpoint discovery for admins (SPEC §6). */
export async function discoverModels(baseUrl: string, apiKey?: string, timeoutMs = 15_000): Promise<DiscoveredModel[]> {
  const url = `${baseUrl.replace(/\/+$/, "")}/models`;
  const response = await fetch(url, {
    headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`GET ${url} failed with ${response.status}`);
  const body = (await response.json()) as { data?: Array<{ id?: unknown; loaded?: unknown }> };
  return (body.data ?? [])
    .filter((entry) => typeof entry.id === "string")
    .map((entry) => ({ id: String(entry.id), loaded: entry.loaded === true }));
}
