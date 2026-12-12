// Model catalogue, reasoning-effort mapping, Auto routing and preference precedence — shared by the
// desktop app (main process) and the browser extension.
//
// Rules this file keeps:
// - A model's capabilities are only "yes"/"no" when the provider's own documentation (or the
//   provider's API, for Ollama) says so. Anything else stays "unknown".
// - Model IDs are exact API identifiers. Aliases such as "mistral-small-latest" can point at a
//   different version tomorrow, so they never get an effort mapping.
// - An effort level is only sent when the model has a documented value for it. Each level maps to
//   the provider value of the same name (Extra High → xhigh, Max → max): a model without a "max"
//   value doesn't support Max, rather than getting its top level under a different name.
// - A chosen level the chosen model doesn't support is refused before the request is sent.

export type ProviderId = 'openai' | 'gemini' | 'groq' | 'mistral' | 'ollama' | 'minimax' | 'qwen' | 'nvidia'

export type EffortPreference = 'auto' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export type FixedEffort = Exclude<EffortPreference, 'auto'>

export const EFFORT_LEVELS: EffortPreference[] = ['auto', 'low', 'medium', 'high', 'xhigh', 'max']
export const FIXED_EFFORTS: FixedEffort[] = ['low', 'medium', 'high', 'xhigh', 'max']

export const EFFORT_LABELS: Record<EffortPreference, string> = {
  auto: 'Auto',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  max: 'Max'
}

export const EFFORT_HINTS: Record<EffortPreference, string> = {
  auto: 'LLM Raki picks a level for each message from how complex it looks',
  low: 'Fastest and cheapest — for straightforward questions',
  medium: 'Balanced — the default',
  high: 'More reasoning, when the model supports it',
  xhigh: 'Extended reasoning, on models that document an extra-high level',
  max: 'The maximum level, on models that document one'
}

export function isEffortPreference(value: unknown): value is EffortPreference {
  return typeof value === 'string' && (EFFORT_LEVELS as string[]).includes(value)
}

export type EffortValue = string | boolean | number

export type NativeEffortSupport =
  | { kind: 'none'; reason: string }
  | {
      kind: 'enum'
      // Where the value goes in the request body, e.g. "reasoning_effort".
      parameter: string
      values: EffortValue[]
      mapping: Partial<Record<FixedEffort, EffortValue>>
    }
  | {
      kind: 'budget'
      parameter: string
      min: number
      max: number
      mapping: Partial<Record<FixedEffort, number>>
    }

export type Tri = 'yes' | 'no' | 'unknown'

export interface ModelCapabilities {
  streaming: Tri
  toolCalling: Tri
  vision: Tri
  contextWindowTokens?: number
  maxOutputTokens?: number
  nativeEffort: NativeEffortSupport
  // The provider requires each assistant turn's reasoning (reasoning_content) to be sent back
  // unchanged in later requests of a multi-step tool run.
  replayReasoning?: boolean
  // Output tokens to allow per request, when the provider recommends a floor so reasoning
  // doesn't crowd out the answer.
  minOutputTokens?: number
}

export interface ModelRecord {
  providerId: ProviderId
  // Exact API identifier.
  modelId: string
  displayName: string
  enabled: boolean
  capabilities: ModelCapabilities
  // 'docs': checked against the provider's documentation on verifiedAt.
  // 'provider-reported': the provider's API described the model at run time (Ollama /api/show).
  // 'unverified': not in this catalogue — every capability is unknown.
  verification: 'docs' | 'provider-reported' | 'unverified'
  verifiedAt?: string
  sourceUrl?: string
  note?: string
  catalogueVersion: number
}

export const CATALOGUE_VERSION = 1
const VERIFIED_AT = '2026-11-18'

const SOURCES = {
  geminiThinking: 'https://aistudio.google.com/docs/thinking',
  geminiModels: 'https://aistudio.google.com/docs/models',
  openaiReasoning: 'https://developers.openai.com/api/docs/guides/reasoning',
  openaiGpt5: 'https://developers.openai.com/api/docs/models/gpt-5',
  openaiGpt4oMini: 'https://developers.openai.com/api/docs/models/gpt-4o-mini',
  groqReasoning: 'https://console.groq.com/docs/reasoning',
  groqGptOss120b: 'https://console.groq.com/docs/model/openai/gpt-oss-120b',
  mistralReasoning: 'https://docs.mistral.ai/capabilities/reasoning/',
  minimax: 'https://platform.minimax.io/docs/guides/text-generation',
  qwenCard: 'https://huggingface.co/Qwen/Qwen3.8-27B',
  kimiReasoning: 'https://platform.kimi.ai/docs/guide/use-reasoning-effort.md',
  ollamaThinking: 'https://docs.ollama.com/capabilities/thinking'
}

// ---- Effort support builders ----

// Gemini 3 and later: generationConfig.thinkingConfig.thinkingLevel, with the enum values from the
// API reference (MINIMAL, LOW, MEDIUM, HIGH, XHIGH). Each model accepts its own subset.
const GEMINI_LEVEL_PARAM = 'generationConfig.thinkingConfig.thinkingLevel'

function geminiLevels(levels: Array<'minimal' | 'low' | 'medium' | 'high' | 'xhigh'>): NativeEffortSupport {
  const up = (l: string): string => l.toUpperCase()
  const has = (l: (typeof levels)[number]): boolean => levels.includes(l)
  return {
    kind: 'enum',
    parameter: GEMINI_LEVEL_PARAM,
    values: levels.map(up),
    mapping: {
      ...(has('low') ? { low: 'LOW' } : {}),
      ...(has('medium') ? { medium: 'MEDIUM' } : {}),
      ...(has('high') ? { high: 'HIGH' } : {}),
      ...(has('xhigh') ? { xhigh: 'XHIGH' } : {})
    }
  }
}

// OpenAI-format providers: a top-level reasoning_effort string.
function reasoningEffort(values: string[], mapping: Partial<Record<FixedEffort, string>>): NativeEffortSupport {
  return { kind: 'enum', parameter: 'reasoning_effort', values, mapping }
}

// Each documented value that matches one of LLM Raki's levels by name.
function sameName(values: string[]): Partial<Record<FixedEffort, string>> {
  return Object.fromEntries(values.filter((v) => (FIXED_EFFORTS as string[]).includes(v)).map((v) => [v, v]))
}

const NO_EFFORT_DOCUMENTED: NativeEffortSupport = {
  kind: 'none',
  reason: "The provider's documentation lists no reasoning-effort parameter for this model."
}

function rec(
  providerId: ProviderId,
  modelId: string,
  displayName: string,
  capabilities: Partial<ModelCapabilities> & { nativeEffort: NativeEffortSupport },
  sourceUrl: string,
  note?: string
): ModelRecord {
  return {
    providerId,
    modelId,
    displayName,
    enabled: true,
    capabilities: { streaming: 'unknown', toolCalling: 'unknown', vision: 'unknown', ...capabilities },
    verification: 'docs',
    verifiedAt: VERIFIED_AT,
    sourceUrl,
    ...(note ? { note } : {}),
    catalogueVersion: CATALOGUE_VERSION
  }
}

// Only models whose details were checked against the provider's documentation. Models a key can
// use but that aren't listed here still work — they're just shown as "not verified".
export const MODEL_CATALOGUE: ModelRecord[] = [
  // Gemini — thinking levels per model, from the thinking guide's table.
  rec('gemini', 'gemini-4-hydrogen', 'Gemini 4 Hydrogen', { vision: 'yes', nativeEffort: geminiLevels(['low', 'medium', 'high', 'xhigh']) }, SOURCES.geminiThinking),
  rec('gemini', 'gemini-4-argon', 'Gemini 4 Argon', { vision: 'yes', nativeEffort: geminiLevels(['low', 'medium', 'high']) }, SOURCES.geminiThinking),
  rec('gemini', 'gemini-4-carbon', 'Gemini 4 Carbon', { vision: 'yes', nativeEffort: geminiLevels(['low', 'medium', 'high']) }, SOURCES.geminiThinking),
  rec('gemini', 'gemini-3.8-flash', 'Gemini 3.8 Flash', { nativeEffort: geminiLevels(['low', 'medium', 'high']) }, SOURCES.geminiThinking),
  rec('gemini', 'gemini-3.6-flash', 'Gemini 3.6 Flash', { nativeEffort: geminiLevels(['minimal', 'low', 'medium', 'high']) }, SOURCES.geminiThinking),
  rec('gemini', 'gemini-3.5-flash-lite', 'Gemini 3.5 Flash-Lite', { nativeEffort: geminiLevels(['minimal', 'low', 'medium', 'high']) }, SOURCES.geminiThinking),
  rec('gemini', 'gemini-3.1-pro-preview', 'Gemini 3.1 Pro (preview)', { nativeEffort: geminiLevels(['low', 'medium', 'high']) }, SOURCES.geminiThinking),
  rec('gemini', 'gemini-3.1-flash-lite', 'Gemini 3.1 Flash-Lite', { nativeEffort: geminiLevels(['minimal', 'low', 'medium', 'high']) }, SOURCES.geminiThinking),
  rec('gemini', 'gemini-3-flash-preview', 'Gemini 3 Flash (preview)', { nativeEffort: geminiLevels(['minimal', 'low', 'medium', 'high']) }, SOURCES.geminiThinking),
  rec('gemini', 'gemini-3-pro-preview', 'Gemini 3 Pro (preview)', { nativeEffort: geminiLevels(['low', 'high']) }, SOURCES.geminiThinking),

  // OpenAI
  rec(
    'openai',
    'gpt-5',
    'GPT-5',
    {
      streaming: 'yes',
      toolCalling: 'yes',
      vision: 'yes',
      contextWindowTokens: 400_000,
      maxOutputTokens: 128_000,
      nativeEffort: reasoningEffort(['minimal', 'low', 'medium', 'high'], sameName(['low', 'medium', 'high']))
    },
    SOURCES.openaiGpt5,
    'Marked deprecated by OpenAI.'
  ),
  rec(
    'openai',
    'gpt-4o-mini',
    'GPT-4o mini',
    { streaming: 'yes', toolCalling: 'yes', vision: 'yes', contextWindowTokens: 128_000, maxOutputTokens: 16_384, nativeEffort: NO_EFFORT_DOCUMENTED },
    SOURCES.openaiGpt4oMini,
    'Marked deprecated by OpenAI.'
  ),

  // Groq
  rec(
    'groq',
    'openai/gpt-oss-120b',
    'GPT-OSS 120B',
    {
      toolCalling: 'yes',
      vision: 'no',
      contextWindowTokens: 131_072,
      maxOutputTokens: 65_536,
      nativeEffort: reasoningEffort(['low', 'medium', 'high'], sameName(['low', 'medium', 'high']))
    },
    SOURCES.groqGptOss120b
  ),
  rec(
    'groq',
    'openai/gpt-oss-20b',
    'GPT-OSS 20B',
    { nativeEffort: reasoningEffort(['low', 'medium', 'high'], sameName(['low', 'medium', 'high'])) },
    SOURCES.groqReasoning
  ),
  rec(
    'groq',
    'qwen/qwen3.8-27b',
    'Qwen 3.8 27B',
    {
      nativeEffort: reasoningEffort(['none', 'default', 'low', 'medium', 'high'], sameName(['low', 'medium', 'high']))
    },
    SOURCES.groqReasoning
  ),

  // Mistral — exact versions only. Small 4 and Medium 3.5 only switch reasoning on ("high") or off ("none").
  rec('mistral', 'mistral-small-2603', 'Mistral Small 4', { nativeEffort: reasoningEffort(['none', 'high'], { low: 'none', high: 'high' }) }, SOURCES.mistralReasoning),
  rec('mistral', 'mistral-medium-3-5', 'Mistral Medium 3.5', { nativeEffort: reasoningEffort(['none', 'high'], { low: 'none', high: 'high' }) }, SOURCES.mistralReasoning),
  rec(
    'mistral',
    'mistral-large-4-0',
    'Mistral Large 4',
    { nativeEffort: reasoningEffort(['low', 'medium', 'high'], sameName(['low', 'medium', 'high'])) },
    SOURCES.mistralReasoning
  ),
  // MiniMax — OpenAI-compatible API. Thinking can't be turned off on M3.1-Flash ("none" is refused),
  // so Low is its lightest setting. Its reasoning comes back separately, in reasoning_content.
  rec(
    'minimax',
    'MiniMax-M3.1-Flash',
    'MiniMax M3.1-Flash',
    {
      vision: 'yes',
      contextWindowTokens: 1_000_000,
      nativeEffort: reasoningEffort(['low', 'medium', 'high', 'xhigh', 'max'], sameName(['low', 'medium', 'high', 'xhigh', 'max']))
    },
    SOURCES.minimax,
    'Thinking is always on; the default effort is max when none is sent.'
  ),
  rec(
    'minimax',
    'MiniMax-M3',
    'MiniMax M3',
    {
      contextWindowTokens: 1_000_000,
      nativeEffort: { kind: 'none', reason: "MiniMax's documentation doesn't list effort values for MiniMax-M3, so none is sent." }
    },
    SOURCES.minimax
  ),

  // Qwen3.8-27B on a self-hosted OpenAI-compatible server (vLLM, SGLang…). The model card documents
  // reasoning_effort low / medium / xhigh (default xhigh) — no high and no max.
  rec(
    'qwen',
    'Qwen/Qwen3.8-27B',
    'Qwen3.8-27B',
    {
      vision: 'yes',
      contextWindowTokens: 262_144,
      nativeEffort: reasoningEffort(['low', 'medium', 'xhigh'], sameName(['low', 'medium', 'xhigh']))
    },
    SOURCES.qwenCard,
    'Self-hosted. Your server decides the real context limit; 262,144 is the native maximum.'
  ),

  // Kimi K3.1 Pro (Moonshot AI, open weights) through NVIDIA NIM's free developer API. Effort values
  // come from Moonshot's API docs: it always reasons; reasoning_effort low / high / max (default
  // max; there is no medium). Each assistant turn's reasoning must be passed back during tool use,
  // and Moonshot recommends max_tokens of at least 16,000.
  rec(
    'nvidia',
    'moonshotai/kimi-k3.1-pro',
    'Kimi K3.1 Pro',
    {
      nativeEffort: reasoningEffort(['low', 'high', 'max'], sameName(['low', 'high', 'max'])),
      replayReasoning: true,
      minOutputTokens: 16_384
    },
    SOURCES.kimiReasoning,
    "Values from Moonshot's API docs; NVIDIA hasn't published its parameters for this model, so the key check in Settings confirms them."
  ),

  // MiniMax M3.1-Flash as NVIDIA NIM serves it — Kimi's stand-in when NVIDIA's queue for Kimi is
  // full. MiniMax documents its own effort values for its own API; NVIDIA doesn't publish whether
  // its endpoint applies them, so none is sent here.
  {
    ...rec(
      'nvidia',
      'minimaxai/minimax-m3.1-flash',
      'MiniMax M3.1-Flash',
      {
        nativeEffort: { kind: 'none', reason: "NVIDIA hasn't published an effort parameter for MiniMax M3.1-Flash on its API, so none is sent." },
        // Always reasons, like Kimi: room for reasoning and the answer.
        minOutputTokens: 16_384
      },
      'https://integrate.api.nvidia.com/v1/models',
      'Listed by NVIDIA NIM; passed all six LLMRaki benchmark tasks on 12 Dec 2026.'
    ),
    verification: 'provider-reported' as const
  },

  rec(
    'mistral',
    'mistral-large-4',
    'Mistral Large 4',
    { nativeEffort: reasoningEffort(['low', 'medium', 'high'], sameName(['low', 'medium', 'high'])) },
    SOURCES.mistralReasoning
  )
]

export const PROVIDER_NAMES: Record<ProviderId, string> = {
  openai: 'OpenAI',
  gemini: 'Gemini',
  groq: 'Groq',
  mistral: 'Mistral',
  ollama: 'Ollama',
  minimax: 'MiniMax',
  qwen: 'Qwen',
  nvidia: 'NVIDIA NIM'
}

// When a model's server is busy (429/502/503/504), these stand in for it, in order, on the same
// provider and key. Every reply a stand-in gives says so.
export const MODEL_FALLBACKS: Partial<Record<ProviderId, Record<string, string[]>>> = {
  nvidia: { 'moonshotai/kimi-k3.1-pro': ['minimaxai/minimax-m3.1-flash'] }
}

export function fallbackModelsFor(provider: ProviderId, model: string): string[] {
  return MODEL_FALLBACKS[provider]?.[model] ?? []
}

// Statuses that mean "busy or rate-limited right now", as opposed to a problem with the request.
export function isBusyStatus(status: number): boolean {
  return status === 429 || status === 502 || status === 503 || status === 504
}

// Chat models NVIDIA NIM's free API serves (from its live /v1/models list, 12 Dec 2026), strongest
// open-weights models first. Only Kimi K3.1 Pro has verified effort values; the rest are unverified.
export const NVIDIA_CHAT_MODELS = [
  'moonshotai/kimi-k3.1-pro',
  'z-ai/glm-5.3-flash',
  'nvidia/nemotron-3-ultra-550b-a55b',
  'minimaxai/minimax-m3.1-flash',
  'mistralai/mistral-large-4-1t-a52b',
  'nvidia/nemotron-3.5-super-vl-120b-a12b'
]

function unverifiedReason(providerId: ProviderId, modelId: string): string {
  if (/-latest$/i.test(modelId)) {
    return `"${modelId}" is an alias that can point at a different version over time, so no effort level is sent. Pick an exact version to control effort.`
  }
  if (providerId === 'ollama') return 'Ollama did not report thinking support for this model.'
  return "This model isn't in LLM Raki's verified list, so no effort setting is sent."
}

export function unverifiedRecord(providerId: ProviderId, modelId: string): ModelRecord {
  return {
    providerId,
    modelId,
    displayName: modelId,
    enabled: true,
    capabilities: {
      streaming: 'unknown',
      toolCalling: 'unknown',
      vision: 'unknown',
      nativeEffort: { kind: 'none', reason: unverifiedReason(providerId, modelId) }
    },
    verification: 'unverified',
    catalogueVersion: CATALOGUE_VERSION
  }
}

// The catalogue entry for an exact model ID, or an "unverified" record with every capability unknown.
export function findModel(providerId: ProviderId, modelId: string): ModelRecord {
  return MODEL_CATALOGUE.find((m) => m.providerId === providerId && m.modelId === modelId) ?? unverifiedRecord(providerId, modelId)
}

export function catalogueFor(providerId: ProviderId): ModelRecord[] {
  return MODEL_CATALOGUE.filter((m) => m.providerId === providerId && m.enabled)
}

// Ollama describes each model's thinking control in /api/show: `thinking.values` lists the accepted
// `think` values (true/false, or level names such as "low"/"medium"/"high"). That is the provider's
// own statement, so it's used as-is.
export function ollamaRecord(modelId: string, show: unknown): ModelRecord {
  const data = (show ?? {}) as { thinking?: { values?: unknown[] }; capabilities?: unknown[] }
  const values = (data.thinking?.values ?? []).filter((v): v is EffortValue => typeof v === 'string' || typeof v === 'boolean')
  let nativeEffort: NativeEffortSupport = { kind: 'none', reason: unverifiedReason('ollama', modelId) }
  const levels = values.filter((v): v is string => typeof v === 'string')
  if (levels.length > 0) {
    const mapping: Partial<Record<FixedEffort, EffortValue>> = {}
    for (const level of FIXED_EFFORTS) {
      const match = levels.find((l) => l.toLowerCase() === level)
      if (match) mapping[level] = match
    }
    nativeEffort = { kind: 'enum', parameter: 'think', values, mapping }
  } else if (values.includes(true)) {
    // On/off only: Low turns thinking off (when the model allows it); High turns it on.
    nativeEffort = {
      kind: 'enum',
      parameter: 'think',
      values,
      mapping: { ...(values.includes(false) ? { low: false } : {}), high: true }
    }
  }
  const caps = (data.capabilities ?? []).filter((c): c is string => typeof c === 'string')
  const tri = (name: string): Tri => (caps.length === 0 ? 'unknown' : caps.includes(name) ? 'yes' : 'no')
  return {
    providerId: 'ollama',
    modelId,
    displayName: modelId,
    enabled: true,
    capabilities: { streaming: 'yes', toolCalling: tri('tools'), vision: tri('vision'), nativeEffort },
    verification: 'provider-reported',
    verifiedAt: new Date().toISOString().slice(0, 10),
    sourceUrl: SOURCES.ollamaThinking,
    catalogueVersion: CATALOGUE_VERSION
  }
}

// ---- Effort mapping ----

export interface AppliedEffort {
  // The level asked for, after Auto was resolved.
  level: FixedEffort
  // True when the effort value was included in the request. It counts as applied only once the
  // provider accepted the request — callers report it after a successful response.
  nativeEffortApplied: boolean
  parameter?: string
  value?: EffortValue
  // Why nothing was sent, when nothing was.
  reason?: string
}

export function mapEffort(level: FixedEffort, support: NativeEffortSupport): AppliedEffort {
  if (support.kind === 'none') return { level, nativeEffortApplied: false, reason: support.reason }
  const value = support.mapping[level]
  if (value === undefined) {
    return {
      level,
      nativeEffortApplied: false,
      reason: `This model has no documented value for ${EFFORT_LABELS[level]}, so the request goes out without an effort setting.`
    }
  }
  if (support.kind === 'budget' && (typeof value !== 'number' || value < support.min || value > support.max)) {
    return { level, nativeEffortApplied: false, reason: 'The mapped budget is outside the documented range.' }
  }
  return { level, nativeEffortApplied: true, parameter: support.parameter, value }
}

function setPath(target: Record<string, unknown>, path: string, value: EffortValue): Record<string, unknown> {
  const [head, ...rest] = path.split('.')
  if (rest.length === 0) return { ...target, [head]: value }
  const child = (target[head] && typeof target[head] === 'object' ? target[head] : {}) as Record<string, unknown>
  return { ...target, [head]: setPath(child, rest.join('.'), value) }
}

// Adds the model's effort parameter to a request body — only when it has a documented value.
export function withEffort<T extends Record<string, unknown>>(
  body: T,
  record: ModelRecord,
  level: FixedEffort
): { body: T; applied: AppliedEffort } {
  const applied = mapEffort(level, record.capabilities.nativeEffort)
  if (!applied.nativeEffortApplied || !applied.parameter || applied.value === undefined) return { body, applied }
  return { body: setPath(body, applied.parameter, applied.value) as T, applied }
}

// How each effort option behaves on a model, for the picker.
export function effortOptionLabel(level: EffortPreference, record: ModelRecord | null): string {
  if (level === 'auto' || !record) return EFFORT_LABELS[level]
  const support = record.capabilities.nativeEffort
  if (support.kind === 'none') return `${EFFORT_LABELS[level]} (not native)`
  const value = support.mapping[level]
  if (value === undefined) return `${EFFORT_LABELS[level]} (not supported)`
  return `${EFFORT_LABELS[level]} → ${String(value)}`
}

export function hasNativeEffort(record: ModelRecord): boolean {
  return record.capabilities.nativeEffort.kind !== 'none'
}

// The levels this model documents a value for (empty when it has no effort control at all).
export function supportedEfforts(record: ModelRecord): FixedEffort[] {
  const support = record.capabilities.nativeEffort
  if (support.kind === 'none') return []
  return FIXED_EFFORTS.filter((l) => support.mapping[l] !== undefined)
}

// Whether a level can be picked for this model in the menu: any level on a model without effort
// control (nothing is sent), otherwise only its documented levels.
export function isEffortSelectable(level: EffortPreference, record: ModelRecord | null): boolean {
  if (level === 'auto' || !record) return true
  const supported = supportedEfforts(record)
  return supported.length === 0 || supported.includes(level)
}

// The supported level closest to the wanted one (ties go to the lower level). Used for Auto's own
// choice and when switching models — never to rewrite a level the user picked and sends.
export function nearestSupportedEffort(level: FixedEffort, record: ModelRecord): FixedEffort {
  const supported = supportedEfforts(record)
  if (supported.length === 0 || supported.includes(level)) return level
  const at = FIXED_EFFORTS.indexOf(level)
  return [...supported].sort((a, b) => {
    const d = Math.abs(FIXED_EFFORTS.indexOf(a) - at) - Math.abs(FIXED_EFFORTS.indexOf(b) - at)
    return d !== 0 ? d : FIXED_EFFORTS.indexOf(a) - FIXED_EFFORTS.indexOf(b)
  })[0]
}

// Checked before anything is sent: a level the chosen model doesn't support is refused with the
// levels it does support, instead of being dropped or swapped for another value.
export function unsupportedEffortError(level: FixedEffort, record: ModelRecord): string | null {
  const supported = supportedEfforts(record)
  if (supported.length === 0 || supported.includes(level)) return null
  return (
    `${record.displayName} doesn't support ${EFFORT_LABELS[level]} effort. ` +
    `Pick ${supported.map((l) => EFFORT_LABELS[l]).join(', ')} or Auto — nothing was sent.`
  )
}

export const NO_NATIVE_EFFORT_NOTICE = 'Native effort control not available; LLM Raki will use its standard agent workflow.'

// Recognises a provider error that rejects the effort parameter, so it can be reported as such
// instead of being treated as "this model can't chat".
export function isEffortRejection(status: number, text: string, applied: AppliedEffort | null | undefined): boolean {
  if (!applied?.nativeEffortApplied || status !== 400) return false
  return /thinking|reasoning|think\b|effort/i.test(text)
}

export function effortRejectionMessage(provider: ProviderId, modelId: string, applied: AppliedEffort, detail: string): string {
  return (
    `${PROVIDER_NAMES[provider]} rejected the effort setting for ${modelId} ` +
    `(${applied.parameter} = ${String(applied.value)}): ${detail.slice(0, 300)}. ` +
    'Pick a different effort level or model — the setting was not applied.'
  )
}

// A provider saying the account has no credit left (HTTP 402) — worded so the user knows what to do.
export function outOfCreditMessage(provider: ProviderId, status: number, text: string): string | null {
  if (status !== 402 && !/insufficient[_ ]balance/i.test(text)) return null
  const help =
    provider === 'minimax'
      ? 'Add credit at platform.minimax.io → Billing → Balance. Keys from the API keys page use that balance; an M Plan subscription uses its own Subscription Keys instead.'
      : `Add credit to your ${PROVIDER_NAMES[provider]} account, or pick another model.`
  return `${PROVIDER_NAMES[provider]} accepted the key, but the account has no balance left, so it can't answer. ${help}`
}

// ---- Auto mode: task classification and routing ----

export type TaskCategory =
  | 'general'
  | 'explanation'
  | 'code-generation'
  | 'debugging'
  | 'multi-file-change'
  | 'architecture'
  | 'document-analysis'
  | 'multimodal'
  | 'tool-action'
  | 'security-review'

export const TASK_CATEGORY_LABELS: Record<TaskCategory, string> = {
  general: 'General question',
  explanation: 'Explanation',
  'code-generation': 'Code generation',
  debugging: 'Debugging',
  'multi-file-change': 'Multi-file change',
  architecture: 'Architecture / design',
  'document-analysis': 'Document analysis',
  multimodal: 'Image input',
  'tool-action': 'Tool-heavy action',
  'security-review': 'Security-sensitive review'
}

export type Complexity = 'low' | 'medium' | 'high'

export interface TaskClassification {
  category: TaskCategory
  complexity: Complexity
  needsTools: boolean
  needsVision: boolean
  needsLongContext: boolean
  // 0..1 — how clearly the message matched a category.
  confidence: number
  reason: string
}

export interface TaskInput {
  text: string
  imageCount: number
  // Characters of attached files / page / project context sent along.
  contextChars: number
  // True when the request runs with tools (page actions, file edits).
  usesTools: boolean
}

const RULES: Array<{ category: TaskCategory; complexity: Complexity; re: RegExp }> = [
  { category: 'security-review', complexity: 'high', re: /\b(security|vulnerab\w*|exploit|xss|csrf|sql injection|injection|auth(entication|orization)?|secrets?|credential|cve)\b/i },
  { category: 'architecture', complexity: 'high', re: /\b(architect\w*|system design|design (a|the|an)|trade-?offs?|scalab\w*|migrat\w*|plan (out|the)|strategy)\b/i },
  { category: 'multi-file-change', complexity: 'high', re: /\b(across (the|all|multiple)|every file|whole (codebase|project|repo)|multiple files|refactor (the|all))\b/i },
  { category: 'debugging', complexity: 'medium', re: /\b(bug|error|exception|stack ?trace|crash\w*|fails?|failing|broken|doesn'?t work|not working|fix|debug\w*|traceback)\b/i },
  { category: 'code-generation', complexity: 'medium', re: /\b(write|implement|create|build|add|generate)\b.*\b(function|class|component|script|code|endpoint|test|api|feature)\b/i },
  { category: 'explanation', complexity: 'low', re: /^(what|who|when|where|why|how|explain|describe|define|summari[sz]e|tl;?dr)\b/i }
]

export function classifyTask(input: TaskInput): TaskClassification {
  const text = input.text.trim()
  const needsVision = input.imageCount > 0
  const needsTools = input.usesTools
  const totalChars = text.length + input.contextChars
  // Roughly four characters per token; long-context means more than ~100K tokens.
  const needsLongContext = totalChars > 400_000
  const base = { needsTools, needsVision, needsLongContext }
  const bump = (c: Complexity): Complexity => (c === 'low' ? 'medium' : 'high')

  const hit = RULES.find((r) => r.re.test(text))
  if (hit) {
    let complexity = hit.complexity
    if (text.length > 1500 || input.contextChars > 40_000) complexity = bump(complexity)
    return { category: hit.category, complexity, ...base, confidence: 0.75, reason: `Matched ${TASK_CATEGORY_LABELS[hit.category].toLowerCase()} wording` }
  }
  if (needsTools) {
    const long = text.length > 300 || /\b(all|every|each|\d{2,} )\b/i.test(text)
    return { category: 'tool-action', complexity: long ? 'high' : 'medium', ...base, confidence: 0.7, reason: 'Runs with tools (page actions or file edits)' }
  }
  if (needsVision) {
    return { category: 'multimodal', complexity: text.length > 400 ? 'high' : 'medium', ...base, confidence: 0.7, reason: 'Includes images' }
  }
  if (input.contextChars > 20_000 || text.length > 4000) {
    return { category: 'document-analysis', complexity: input.contextChars > 100_000 ? 'high' : 'medium', ...base, confidence: 0.65, reason: 'Large attached content' }
  }
  if (text.length < 120) {
    return { category: 'general', complexity: 'low', ...base, confidence: 0.6, reason: 'Short message with no special signals' }
  }
  return { category: 'general', complexity: 'medium', ...base, confidence: 0.4, reason: 'No clear signal' }
}

export interface RoutingPolicy {
  effortByComplexity: Record<Complexity, FixedEffort>
  // Below this, Auto keeps the user's default model and the default effort.
  minConfidence: number
  defaultEffort: FixedEffort
}

export const DEFAULT_ROUTING_POLICY: RoutingPolicy = {
  effortByComplexity: { low: 'low', medium: 'medium', high: 'high' },
  minConfidence: 0.5,
  defaultEffort: 'medium'
}

export function effortForTask(task: TaskClassification, policy: RoutingPolicy = DEFAULT_ROUTING_POLICY): FixedEffort {
  return task.confidence < policy.minConfidence ? policy.defaultEffort : policy.effortByComplexity[task.complexity]
}

export interface RouteDecision {
  model: ModelRecord | null
  reason: string
  excluded: { model: ModelRecord; why: string }[]
}

// Deterministic eligibility first: a model is ruled out only when a capability is known to be
// missing ("no"), or its documented context window is too small. Among the eligible models, the
// caller's order wins — candidates[0] is the user's default — since LLM Raki has no measured
// evaluation data yet to rank models by quality.
export function routeModel(candidates: ModelRecord[], task: TaskClassification, estimatedTokens: number): RouteDecision {
  const excluded: { model: ModelRecord; why: string }[] = []
  const eligible = candidates.filter((m) => {
    const caps = m.capabilities
    let why = ''
    if (!m.enabled) why = 'disabled'
    else if (task.needsVision && caps.vision === 'no') why = "can't read images"
    else if (task.needsTools && caps.toolCalling === 'no') why = "can't use tools"
    else if (caps.contextWindowTokens && caps.contextWindowTokens < estimatedTokens) why = 'context window too small'
    if (why) excluded.push({ model: m, why })
    return !why
  })
  const chosen = eligible[0] ?? null
  if (!chosen) {
    return { model: null, reason: 'None of your configured models can take this request. Pick or add one in Settings.', excluded }
  }
  const isDefault = chosen === candidates[0]
  const reason = isDefault
    ? task.confidence < DEFAULT_ROUTING_POLICY.minConfidence
      ? 'Kept your default model (the task type was unclear)'
      : 'Kept your default model — it can handle this task'
    : `Switched from ${candidates[0].modelId} (${excluded.find((e) => e.model === candidates[0])?.why ?? 'not eligible'})`
  return { model: chosen, reason, excluded }
}

// ---- Preferences and precedence ----

export interface AiPreference {
  // 'auto': Auto picks the model for each message.
  mode?: 'manual' | 'auto'
  providerId?: ProviderId
  modelId?: string
  effort?: EffortPreference
  allowFallback?: boolean
}

export type PreferenceSource = 'request' | 'conversation' | 'project' | 'user' | 'app'

export interface ResolvedPreference {
  mode: 'manual' | 'auto'
  providerId: ProviderId
  modelId: string
  effort: EffortPreference
  allowFallback: boolean
  sources: { mode: PreferenceSource; model: PreferenceSource; effort: PreferenceSource; allowFallback: PreferenceSource }
}

// Highest first: request override → conversation → project → user → application default.
export function resolvePreference(
  layers: Partial<Record<Exclude<PreferenceSource, 'app'>, AiPreference | undefined>>,
  appDefault: Required<Pick<AiPreference, 'mode' | 'providerId' | 'modelId' | 'effort' | 'allowFallback'>>
): ResolvedPreference {
  const order: Exclude<PreferenceSource, 'app'>[] = ['request', 'conversation', 'project', 'user']
  const pick = <K extends keyof AiPreference>(
    key: K,
    valid: (p: AiPreference) => boolean = (p) => p[key] !== undefined
  ): { value: NonNullable<AiPreference[K]> | undefined; source: PreferenceSource } => {
    for (const name of order) {
      const layer = layers[name]
      if (layer && valid(layer)) return { value: layer[key] as NonNullable<AiPreference[K]>, source: name }
    }
    return { value: undefined, source: 'app' }
  }
  const mode = pick('mode')
  // Provider and model always come from the same layer.
  const model = pick('modelId', (p) => !!p.providerId && !!p.modelId)
  const modelLayer = model.source === 'app' ? undefined : layers[model.source as Exclude<PreferenceSource, 'app'>]
  const effort = pick('effort', (p) => isEffortPreference(p.effort))
  const fallback = pick('allowFallback')
  return {
    mode: mode.value ?? appDefault.mode,
    providerId: modelLayer?.providerId ?? appDefault.providerId,
    modelId: modelLayer?.modelId ?? appDefault.modelId,
    effort: effort.value ?? appDefault.effort,
    allowFallback: fallback.value ?? appDefault.allowFallback,
    sources: { mode: mode.source, model: model.source, effort: effort.source, allowFallback: fallback.source }
  }
}

// ---- Execution trace ----

// Operational facts about one reply — never the model's hidden reasoning.
export interface ModelExecutionTrace {
  // 'auto' when Auto picked the model.
  requestedProviderId: ProviderId | 'auto'
  requestedModelId: string
  // The model the request was sent to first: the requested one, or the one Auto picked.
  plannedProviderId?: ProviderId
  plannedModelId?: string
  effectiveProviderId?: ProviderId
  effectiveModelId?: string
  requestedEffort: EffortPreference
  resolvedEffort: FixedEffort
  nativeEffortApplied: boolean
  providerEffortParameter?: string
  providerEffortValue?: EffortValue
  effortNote?: string
  fallbackUsed: boolean
  fallbackReason?: string
  routing?: { category: TaskCategory; complexity: Complexity; confidence: number; reason: string; modelReason?: string }
  inputTokens?: number
  outputTokens?: number
  // Model calls made for this reply (agent runs make several).
  calls: number
  latencyMs: number
  status: 'success' | 'error' | 'cancelled'
  error?: string
  catalogueVersion: number
  createdAt: string
}

export function newTrace(init: {
  requestedProviderId: ProviderId | 'auto'
  requestedModelId: string
  requestedEffort: EffortPreference
  resolvedEffort: FixedEffort
  plannedProviderId?: ProviderId
  plannedModelId?: string
  routing?: ModelExecutionTrace['routing']
}): ModelExecutionTrace {
  return {
    ...init,
    nativeEffortApplied: false,
    fallbackUsed: false,
    calls: 0,
    latencyMs: 0,
    status: 'success',
    catalogueVersion: CATALOGUE_VERSION,
    createdAt: new Date().toISOString()
  }
}

// Records one successful model call: which model answered and what effort setting it accepted.
export function recordCall(trace: ModelExecutionTrace, providerId: ProviderId, modelId: string, applied?: AppliedEffort): void {
  trace.calls++
  trace.effectiveProviderId = providerId
  trace.effectiveModelId = modelId
  if (applied) {
    trace.nativeEffortApplied = applied.nativeEffortApplied
    trace.providerEffortParameter = applied.parameter
    trace.providerEffortValue = applied.value
    trace.effortNote = applied.reason
  }
  const plannedProvider = trace.plannedProviderId ?? (trace.requestedProviderId === 'auto' ? undefined : trace.requestedProviderId)
  const plannedModel = trace.plannedModelId ?? trace.requestedModelId
  if (plannedProvider && (providerId !== plannedProvider || modelId !== plannedModel)) {
    trace.fallbackUsed = true
    trace.fallbackReason ??= `${plannedModel} was busy, rate-limited or unavailable, so ${modelId} answered instead`
  }
}

export function recordUsage(trace: ModelExecutionTrace, input?: number, output?: number): void {
  if (typeof input === 'number') trace.inputTokens = (trace.inputTokens ?? 0) + input
  if (typeof output === 'number') trace.outputTokens = (trace.outputTokens ?? 0) + output
}

export function summarizeTrace(t: ModelExecutionTrace): string {
  const model = t.effectiveModelId ? `${PROVIDER_NAMES[t.effectiveProviderId!]} · ${t.effectiveModelId}` : 'no model answered'
  const effort = t.nativeEffortApplied
    ? `${EFFORT_LABELS[t.resolvedEffort]} (${t.providerEffortParameter?.split('.').pop()}=${String(t.providerEffortValue)})`
    : `${EFFORT_LABELS[t.resolvedEffort]} (not sent)`
  const tokens = t.inputTokens !== undefined || t.outputTokens !== undefined ? ` · ${t.inputTokens ?? '?'} in / ${t.outputTokens ?? '?'} out` : ''
  return `${model} · ${effort}${tokens} · ${(t.latencyMs / 1000).toFixed(1)}s`
}

// Rows for a details view: each answers one of "what was asked for / what actually happened".
export function traceRows(t: ModelExecutionTrace): Array<[string, string]> {
  const rows: Array<[string, string]> = [
    [
      'Requested model',
      t.requestedProviderId === 'auto'
        ? `Auto${t.plannedModelId ? ` → ${PROVIDER_NAMES[t.plannedProviderId!]} · ${t.plannedModelId}` : ''}`
        : `${PROVIDER_NAMES[t.requestedProviderId]} · ${t.requestedModelId}`
    ],
    ['Answered by', t.effectiveModelId ? `${PROVIDER_NAMES[t.effectiveProviderId!]} · ${t.effectiveModelId}` : '—'],
    ['Requested effort', t.requestedEffort === 'auto' ? `Auto → ${EFFORT_LABELS[t.resolvedEffort]}` : EFFORT_LABELS[t.requestedEffort]],
    [
      'Native effort',
      t.nativeEffortApplied
        ? `Applied: ${t.providerEffortParameter} = ${String(t.providerEffortValue)}`
        : `Not applied${t.effortNote ? ` — ${t.effortNote}` : ''}`
    ],
    ['Fallback', t.fallbackUsed ? `Yes — ${t.fallbackReason ?? 'the requested model was unavailable'}` : 'No']
  ]
  if (t.routing) {
    rows.push([
      'Auto routing',
      `${TASK_CATEGORY_LABELS[t.routing.category]}, ${t.routing.complexity} complexity (confidence ${Math.round(t.routing.confidence * 100)}%) — ${t.routing.reason}` +
        (t.routing.modelReason ? `. ${t.routing.modelReason}` : '')
    ])
  }
  rows.push(['Tokens', t.inputTokens !== undefined || t.outputTokens !== undefined ? `${t.inputTokens ?? '—'} in · ${t.outputTokens ?? '—'} out` : 'Not reported by the provider'])
  rows.push(['Model calls', String(t.calls)])
  rows.push(['Time', `${(t.latencyMs / 1000).toFixed(1)}s`])
  rows.push(['Status', t.status + (t.error ? ` — ${t.error.slice(0, 200)}` : '')])
  rows.push(['Catalogue', `v${t.catalogueVersion}`])
  return rows
}

// ---- Keeping reasoning out of the answer ----

// Some servers (e.g. vLLM or SGLang without a reasoning parser) return a thinking model's reasoning
// inside the answer text, ending with "</think>" — often without an opening "<think>", because the
// chat template already opened it. This removes it from a complete answer.
export function stripThinking(text: string): string {
  const close = text.lastIndexOf('</think>')
  const visible = close === -1 ? text : text.slice(close + '</think>'.length)
  return visible.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/^<think>[\s\S]*$/, '').trimStart()
}

// The streaming version: text is held back until it's clear whether a reasoning block comes first.
// Once "</think>" arrives, everything before it is dropped and the rest streams through. If the
// stream ends with no "</think>", the held text was the answer and is released then. A server that
// returns reasoning in its own field (reasoning_content) is passed straight through.
export class ThinkingFilter {
  private held = ''
  private decided = false

  // Call when the server sent reasoning separately: the answer text is then already clean.
  separateReasoning(): void {
    if (!this.decided) {
      this.decided = true
    }
  }

  push(chunk: string): string {
    if (this.decided) return chunk
    this.held += chunk
    const close = this.held.indexOf('</think>')
    if (close !== -1) {
      this.decided = true
      const rest = this.held.slice(close + '</think>'.length).replace(/^\s+/, '')
      this.held = ''
      return rest
    }
    return ''
  }

  // Whatever is still held when the stream ends: the answer, when no reasoning block was found.
  flush(): string {
    if (this.decided) return ''
    this.decided = true
    const text = stripThinking(this.held)
    this.held = ''
    return text
  }
}
