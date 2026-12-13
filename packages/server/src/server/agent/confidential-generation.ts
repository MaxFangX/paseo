// PATCH(confidential-provider): fork-only. Content of a provider marked `confidential: true`
// in `agents.providers` goes only to confidential providers for metadata generation: a first
// prompt for its title and branch, a checkout's diff for a commit message or PR text.
// See docs/custom-providers.md.
import type { FirstAgentContext } from "@getpaseo/protocol/messages";
import type { ProviderOverride } from "@getpaseo/protocol/provider-config";
import type { StructuredGenerationProvider } from "./agent-response-loop.js";
import type { ProviderSnapshotManager } from "./provider-snapshot-manager.js";
import {
  resolveStructuredGenerationProviders,
  type ResolveStructuredGenerationProvidersOptions,
} from "./structured-generation-providers.js";

/** The agent whose content a generation prompt carries. */
export interface GenerationSource {
  provider?: string | null;
  model?: string | null;
  thinkingOptionId?: string | null;
}

/**
 * What to do when the source is not known and some provider is confidential:
 * `"none"` generates nothing, `"any"` generates as if no provider were confidential.
 */
export type UnknownSourcePolicy = "none" | "any";

/** Optional so that a fake with only `listProviders` still fits; the real manager has it. */
export type ConfidentialProviderLookup = Partial<
  Pick<ProviderSnapshotManager, "confidentialProviderIds">
>;

export interface ResolveGenerationProvidersOptions extends Omit<
  ResolveStructuredGenerationProvidersOptions,
  "providerSnapshotManager"
> {
  providerSnapshotManager: Pick<ProviderSnapshotManager, "listProviders"> &
    ConfidentialProviderLookup;
  source: GenerationSource | undefined;
  unknownSource: UnknownSourcePolicy;
}

/** The part of a first-agent context that says which provider its prompt is for. */
export type FirstAgentSource = Pick<FirstAgentContext, "provider" | "model">;

export function firstAgentSource(agent: {
  provider?: string | null;
  model?: string | null;
}): FirstAgentSource {
  const provider = agent.provider?.trim();
  if (!provider) return {};
  const model = agent.model?.trim();
  return { provider, ...(model ? { model } : {}) };
}

/** From `provider` or `provider/model`, as the Paseo tools take it. */
export function firstAgentSourceFromArg(
  providerModel: string | null | undefined,
): FirstAgentSource {
  const [provider, ...model] = (providerModel ?? "").split("/");
  return firstAgentSource({ provider, model: model.join("/") });
}

const NO_PROVIDERS: ReadonlySet<string> = new Set();

export function confidentialProviderIds(
  overrides: Record<string, ProviderOverride> | undefined,
): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const [providerId, override] of Object.entries(overrides ?? {})) {
    if (override.confidential) ids.add(providerId);
  }
  return ids;
}

/** A stored or live agent, as far as a checkout's confidentiality goes. */
export interface CheckoutAgent {
  provider: string;
  cwd: string;
  archivedAt?: string | null;
  internal?: boolean;
  config?: { model?: string | null } | null;
  runtimeInfo?: { model?: string | null } | null;
}

/**
 * Whose content a checkout's diff is: the focused agent, or else an agent in the checkout
 * on a confidential provider, since such an agent may have written what the diff shows.
 */
export async function resolveCheckoutSource(input: {
  cwd: string;
  focused: GenerationSource | undefined;
  providerSnapshotManager: ConfidentialProviderLookup;
  listAgents: (() => Promise<readonly CheckoutAgent[]>) | undefined;
}): Promise<GenerationSource | undefined> {
  const { cwd, focused, listAgents } = input;
  const confidential = input.providerSnapshotManager.confidentialProviderIds?.() ?? NO_PROVIDERS;
  const focusedProvider = focused?.provider?.trim();
  if (confidential.size === 0 || !listAgents) return focused;
  if (focusedProvider && confidential.has(focusedProvider)) return focused;

  const agent = (await listAgents()).find(
    (candidate) =>
      candidate.cwd === cwd &&
      !candidate.archivedAt &&
      !candidate.internal &&
      confidential.has(candidate.provider),
  );
  if (!agent) return focused;
  return firstAgentSource({
    provider: agent.provider,
    model: agent.runtimeInfo?.model ?? agent.config?.model,
  });
}

/**
 * The providers to try for a generation prompt, in order. Content that is confidential, or
 * may be, goes only to confidential providers: those of the configured list in its order,
 * then the source's own model.
 */
export async function resolveGenerationProviders(
  options: ResolveGenerationProvidersOptions,
): Promise<StructuredGenerationProvider[]> {
  const { source, unknownSource, ...upstream } = options;
  const confidential = options.providerSnapshotManager.confidentialProviderIds?.() ?? NO_PROVIDERS;
  const provider = source?.provider?.trim();

  const mayLeave = provider ? !confidential.has(provider) : unknownSource === "any";
  if (confidential.size === 0 || mayLeave) {
    return resolveStructuredGenerationProviders(upstream);
  }

  // Without a configured list the upstream order is the built-in defaults, which are
  // chosen for other providers' content, so only the source's own model stands.
  const hasConfiguredList = (upstream.daemonConfig?.metadataGeneration?.providers?.length ?? 0) > 0;
  const configured = hasConfiguredList ? await resolveStructuredGenerationProviders(upstream) : [];

  // Automatic mode with the source as the selection yields the defaults, then the
  // source's own model. Only candidates on the source's provider survive.
  const own = provider
    ? await resolveStructuredGenerationProviders({
        ...upstream,
        daemonConfig: null,
        currentSelection: source,
      })
    : [];

  return dedupe([
    ...configured.filter((candidate) => confidential.has(candidate.provider)),
    ...own.filter((candidate) => candidate.provider === provider),
  ]);
}

function dedupe(
  candidates: readonly StructuredGenerationProvider[],
): StructuredGenerationProvider[] {
  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    const key = [candidate.provider, candidate.model ?? "", candidate.thinkingOptionId ?? ""].join(
      "\0",
    );
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
