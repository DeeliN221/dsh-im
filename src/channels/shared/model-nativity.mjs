// Native-model gate for IM conversations.
//
// The Host model catalog is the union of two very different things: LLM provider
// models that the DSH agent loop runs inline, and full-Agent runtime models that
// a plugin contributes through `externalAgents.catalog()`. Installed together
// they share one selector — dsh-acp appends its engine groups (`acp:agy`,
// `acp:copilot`) — but an engine model cannot execute in the Session that asked
// for it: selecting one opens a replacement ACP Session (or archives the native
// one), which is a web-only capability. An IM conversation, a WeChat chat
// included, must therefore never list, select, or inherit one.
//
// The judgment is structural, never cosmetic: an entry is non-native when the
// catalog declares a non-native execution for it (`group.execution` /
// `model.execution`) or when its provider id belongs to an engine runtime. A
// display name is user-facing copy and could translate to anything, so it never
// decides routing.

/**
 * Executions that run inside the DSH agent loop, i.e. a model this conversation
 * can execute itself. `llm` is the core's own name; `native` is accepted for a
 * catalog that spells the same meaning out. Matching is case-insensitive.
 */
export const NATIVE_MODEL_EXECUTIONS = Object.freeze(['llm', 'native']);

/**
 * Provider id prefixes owned by a full-Agent runtime. Every ACP engine model is
 * advertised as `acp:<engine>` and the engine binding is the only provider the
 * ACP plugin accepts, so the prefix is authoritative even when the catalog does
 * not declare an execution.
 */
export const NON_NATIVE_PROVIDER_PREFIXES = Object.freeze(['acp:']);

/** Whether a provider id belongs to a non-native (engine) runtime. */
export function isNonNativeProvider(provider) {
  if (typeof provider !== 'string' || !provider) return false;
  const normalized = provider.toLowerCase();
  return NON_NATIVE_PROVIDER_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

/**
 * The execution an entry declares, most specific first. `null` means the
 * catalog says nothing and the provider id has to answer for it.
 */
export function declaredModelExecution(group, model) {
  for (const value of [model?.execution, group?.execution]) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

/** Whether one catalog model belongs to a runtime this conversation cannot run. */
export function isNonNativeModel(group, model) {
  const execution = declaredModelExecution(group, model);
  if (execution !== null) {
    return !NATIVE_MODEL_EXECUTIONS.includes(execution.toLowerCase());
  }
  return isNonNativeProvider(group?.id);
}

/**
 * Whether a stored selection names an engine model.
 *
 * A selection carries no execution, so the provider id is the whole judgment —
 * and it is enough: the ACP plugin binds every engine session to `acp:<engine>`
 * and re-reads the provider from that durable binding.
 */
export function isNonNativeSelection(selection) {
  return isNonNativeProvider(selection?.provider);
}

/** Whether a stored selection is one this conversation may execute itself. */
export function isNativeSelection(selection) {
  return Boolean(selection)
    && typeof selection.provider === 'string' && Boolean(selection.provider)
    && typeof selection.model === 'string' && Boolean(selection.model)
    && !isNonNativeSelection(selection);
}

/**
 * Split a catalog into the part an IM conversation may offer and the entries
 * held back for the web ACP surface.
 *
 * `excluded` records every dropped model with its 1-based position in the
 * unfiltered order, so an explicit `/model <序号>` or `provider/model` naming a
 * held-back model can be refused with an explanation instead of a stale
 * "unknown model" answer. The position is what the catalog listed before the
 * filter renumbered the offered models.
 * @param catalog - raw catalog: `{ groups, failures }` plus any extra fields.
 * @returns the native groups/failures and the excluded model records.
 */
export function partitionNativeCatalog(catalog) {
  const groups = [];
  const failures = [];
  const excluded = [];
  let position = 0;
  for (const group of Array.isArray(catalog?.groups) ? catalog.groups : []) {
    const models = [];
    const listed = Array.isArray(group?.models) ? group.models : [];
    for (const model of listed) {
      position += 1;
      if (isNonNativeModel(group, model)) {
        excluded.push({
          provider: typeof group?.id === 'string' ? group.id : '',
          model: typeof model?.id === 'string' ? model.id : '',
          position,
        });
        continue;
      }
      models.push(model);
    }
    // Keep a group the Host itself listed without models; only a group this gate
    // emptied disappears, so the offered list never grows an empty heading.
    if (models.length > 0 || listed.length === 0) groups.push({ ...group, models });
  }
  for (const failure of Array.isArray(catalog?.failures) ? catalog.failures : []) {
    if (isNonNativeProvider(failure?.id)) continue;
    failures.push(failure);
  }
  return { groups, failures, excluded };
}

/**
 * The same catalog with engine models removed and the exclusion record attached.
 *
 * Attaching `excluded` (only when something was removed) keeps the returned
 * catalog shape-compatible with every existing consumer while giving the model
 * command the evidence it needs to explain a refusal. A catalog that holds no
 * engine model is returned unchanged — same object, no extra field — so a Host
 * without an engine runtime pays nothing for this gate.
 * @param catalog - validated catalog from the Host.
 * @returns a catalog holding native entries only.
 */
export function withNativeModelsOnly(catalog) {
  const { groups, failures, excluded } = partitionNativeCatalog(catalog);
  const prior = Array.isArray(catalog?.excluded) ? catalog.excluded : [];
  const droppedFailures = failures.length !== (Array.isArray(catalog?.failures)
    ? catalog.failures.length : 0);
  if (excluded.length === 0 && prior.length === 0 && !droppedFailures
    && groups.length === (Array.isArray(catalog?.groups) ? catalog.groups.length : 0)) {
    return catalog;
  }
  const all = [...prior, ...excluded];
  return {
    ...catalog,
    groups,
    failures,
    ...(all.length > 0 ? { excluded: all } : {}),
  };
}

/** Whether the catalog still advertises a native model with exactly this id. */
export function nativeCatalogEntry(catalog, selection) {
  if (!isNativeSelection(selection)) return undefined;
  const provider = catalog?.groups?.find?.((group) => group?.id === selection.provider);
  if (!provider) return undefined;
  return provider.models?.find?.((model) => model?.id === selection.model);
}

/** The first native model the catalog offers, in catalog order. */
export function firstNativeSelection(catalog) {
  for (const group of Array.isArray(catalog?.groups) ? catalog.groups : []) {
    if (isNonNativeProvider(group?.id)) continue;
    for (const model of Array.isArray(group?.models) ? group.models : []) {
      if (!isNonNativeModel(group, model)
        && typeof model?.id === 'string' && model.id) {
        return { provider: group.id, model: model.id };
      }
    }
  }
  return null;
}

/**
 * A native model a bot may be moved to when its configured model cannot run.
 *
 * Preference order: the model the bot last ran natively (still advertised), then
 * the first native model in the catalog. The returned selection omits the
 * reasoning effort unless that effort is still advertised for the chosen model,
 * so a stale level cannot fail the fallback.
 * @param catalog - catalog (raw or already native-only).
 * @param lastUsed - last native selection this bot actually executed.
 * @returns `{ selection, source }` or null when the catalog lists no native model.
 */
export function nativeFallbackSelection(catalog, lastUsed) {
  if (isNativeSelection(lastUsed)) {
    const entry = nativeCatalogEntry(catalog, lastUsed);
    if (entry) {
      const effort = lastUsed.reasoningEffort;
      const supported = typeof effort === 'string' && effort
        && entry.reasoning?.efforts?.some?.((level) => level?.id === effort);
      return {
        selection: {
          provider: lastUsed.provider,
          model: lastUsed.model,
          ...(supported ? { reasoningEffort: effort } : {}),
        },
        source: 'last-used',
      };
    }
  }
  const first = firstNativeSelection(catalog);
  return first ? { selection: first, source: 'first' } : null;
}
