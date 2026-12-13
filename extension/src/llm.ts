// Talks to the AI providers. Requests go through a chain — the main provider first, then any other
// free provider with a key (Gemini → Groq → Mistral) — so one provider's rate limit or overload hands
// the request to the next instead of stopping. Only when every provider is unavailable does it wait,
// using the providers' own retry times (or a short back-off when a server is just busy).
import { geminiRequest } from './geminiRequest'
import {
  busyDelaySeconds,
  clearBusy,
  EffortRejectedError,
  isTransientStatus,
  LimitedError,
  parseRetrySeconds,
  TooLargeError,
  type LimitReason,
  type RateLimitHooks
} from './limits'
import {
  describeError,
  modelFor,
  OLLAMA_BASE_URL,
  OLLAMA_UNREACHABLE,
  PROVIDER_LABELS,
  toWireMessages,
  type WireImage,
  type WireMessage
} from './providers'
import {
  effortRejectionMessage,
  fallbackModelsFor,
  findModel,
  isEffortRejection,
  ollamaRecord,
  outOfCreditMessage,
  withEffort,
  stripThinking,
  ThinkingFilter,
  type AppliedEffort,
  type FixedEffort,
  type ModelRecord
} from '../../shared/modelCatalog'
import { countFindings, mergeFindings, redactSensitive, type Findings } from './privacy'
import type { ChatMessage, Provider, Settings } from './types'

export type { RateLimitHooks } from './limits'

// ---- Privacy filter ----
// streamChat and callWithTools are the only ways a request reaches a provider, and both pass
// everything through redactSensitive() first: page text, the agent's page snapshots, attached
// files, the user's own messages and profile. Passwords, card numbers, ID numbers, keys and the
// like go out as "[redacted: …]" markers. (Images can't be filtered and are sent as they are.)

function protect(text: string, found: Findings): string {
  const result = redactSensitive(text)
  mergeFindings(found, result.found)
  return result.text
}

function reportProtected(found: Findings, hooks: RateLimitHooks): void {
  if (countFindings(found) > 0) hooks.onProtect?.(found)
}

function protectWire(wire: WireMessage[], hooks: RateLimitHooks): WireMessage[] {
  const found: Findings = {}
  const safe = wire.map((m) => ({ ...m, content: protect(m.content, found) }))
  reportProtected(found, hooks)
  return safe
}

// An agent run sends its growing list of turns at every step; each turn is filtered (and its
// findings reported) the first time it goes out, and that copy is reused after.
const protectedTurns = new WeakMap<Turn, Turn>()
// Likewise the run's system prompt, which holds no page content but may hold the user's profile.
const protectedSystems = new WeakMap<RateLimitHooks, { system: string; safe: string }>()

function protectTurn(turn: Turn, found: Findings): Turn {
  if (turn.role === 'tool') {
    return {
      ...turn,
      results: turn.results.map((r) => ({ ...r, output: protect(r.output, found) })),
      ...(turn.userNote ? { userNote: protect(turn.userNote, found) } : {})
    }
  }
  // An assistant turn's Gemini parts and tool calls are replayed untouched (Gemini checks its signatures).
  return { ...turn, text: protect(turn.text, found) }
}

function protectRun(system: string, turns: Turn[], hooks: RateLimitHooks): { system: string; turns: Turn[] } {
  const found: Findings = {}
  let memo = protectedSystems.get(hooks)
  if (!memo || memo.system !== system) {
    memo = { system, safe: protect(system, found) }
    protectedSystems.set(hooks, memo)
  }
  const safeTurns = turns.map((turn) => {
    let safe = protectedTurns.get(turn)
    if (!safe) {
      safe = protectTurn(turn, found)
      protectedTurns.set(turn, safe)
    }
    return safe
  })
  reportProtected(found, hooks)
  return { system: memo.safe, turns: safeTurns }
}

// ---- Model records and effort ----

// Ollama describes each model's thinking control itself; asked once per model per panel session.
const ollamaRecords = new Map<string, Promise<ModelRecord>>()

export function ollamaModelRecord(model: string): Promise<ModelRecord> {
  let record = ollamaRecords.get(model)
  if (!record) {
    record = fetch(`${OLLAMA_BASE_URL}/api/show`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model }),
      signal: AbortSignal.timeout(3000)
    })
      .then((r) => (r.ok ? r.json() : {}))
      .then((data) => ollamaRecord(model, data))
      .catch(() => ollamaRecord(model, {}))
    ollamaRecords.set(model, record)
  }
  return record
}

export async function modelRecord(provider: Provider, model: string): Promise<ModelRecord> {
  return provider === 'ollama' ? ollamaModelRecord(model) : findModel(provider, model)
}

// The effort level for this request: resolved per message by the caller, or the chosen default.
function effortLevel(settings: Settings): FixedEffort {
  if (settings.runEffort) return settings.runEffort
  return settings.effort && settings.effort !== 'auto' ? settings.effort : 'medium'
}

function geminiUsage(meta: unknown, hooks: RateLimitHooks): void {
  const m = meta as { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number } | undefined
  if (!m) return
  const output = m.candidatesTokenCount === undefined && m.thoughtsTokenCount === undefined ? undefined : (m.candidatesTokenCount ?? 0) + (m.thoughtsTokenCount ?? 0)
  hooks.onUsage?.(m.promptTokenCount, output)
}

function compatUsage(usage: unknown, hooks: RateLimitHooks): void {
  const u = usage as { prompt_tokens?: number; completion_tokens?: number } | undefined
  if (u) hooks.onUsage?.(u.prompt_tokens, u.completion_tokens)
}

// Per-minute limits reset within a minute or so; anything longer is a daily limit, not worth waiting out.
const MAX_WAIT_SECONDS = 90
// Enough rounds to ride out a minute or two of "high demand" (back-off 5s, 10s, 20s, 30s…) before giving up.
const MAX_WAIT_ROUNDS = 7

const BACKUP_ORDER: Provider[] = ['nvidia', 'gemini', 'groq', 'mistral']
// Paid or self-hosted providers that can answer when Auto picks them, but aren't used as free backups.
const OTHER_PROVIDERS: Provider[] = ['minimax', 'openai', 'qwen']

// OpenAI, Groq, Mistral, MiniMax and a self-hosted Qwen server all speak the OpenAI chat-completions format.
type CompatProvider = 'openai' | 'groq' | 'mistral' | 'minimax' | 'qwen' | 'nvidia'
const COMPAT: Record<CompatProvider, { url: (s: Settings) => string; key: (s: Settings) => string }> = {
  openai: { url: () => 'https://api.openai.com/v1/chat/completions', key: (s) => s.openaiKey },
  groq: { url: () => 'https://api.groq.com/openai/v1/chat/completions', key: (s) => s.groqKey },
  mistral: { url: () => 'https://api.mistral.ai/v1/chat/completions', key: (s) => s.mistralKey },
  minimax: { url: () => 'https://api.minimax.io/v1/chat/completions', key: (s) => s.minimaxKey },
  qwen: { url: (s) => `${qwenBase(s)}/chat/completions`, key: (s) => s.qwenKey },
  nvidia: { url: () => 'https://integrate.api.nvidia.com/v1/chat/completions', key: (s) => s.nvidiaKey }
}

export function qwenBase(settings: Settings): string {
  return settings.qwenBaseUrl.trim().replace(/\/+$/, '')
}

function hasKey(settings: Settings, provider: Provider): boolean {
  if (provider === 'gemini') return !!settings.geminiKey
  if (provider === 'ollama') return true
  // A self-hosted Qwen server may not need a key; it counts once its address is set.
  if (provider === 'qwen') return !!qwenBase(settings)
  return !!COMPAT[provider].key(settings)
}

// Providers ready to take requests: the chosen one first, then any other with a key. Ollama counts
// only when it's the chosen provider, since it may not be installed or running otherwise.
export function configuredProviders(settings: Settings): Provider[] {
  const order: Provider[] = [settings.provider, ...BACKUP_ORDER, ...OTHER_PROVIDERS]
  // Local servers (Ollama, self-hosted Qwen) only count when chosen or, for Qwen, given a key: they may not be running.
  return [...new Set(order)].filter((p) =>
    p === 'ollama' ? settings.provider === 'ollama' : p === 'qwen' ? settings.provider === 'qwen' || (!!settings.qwenKey && hasKey(settings, p)) : hasKey(settings, p)
  )
}

export function providerChain(settings: Settings): Provider[] {
  const chain: Provider[] = [settings.provider]
  if (settings.fallback !== false) {
    for (const p of BACKUP_ORDER) if (p !== settings.provider && hasKey(settings, p)) chain.push(p)
  }
  return chain
}

// Providers (other than Gemini, which tracks this per model) that can't take requests until a given time.
const coolingUntil = new Map<Provider, { until: number; reason: LimitReason }>()

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new DOMException('Aborted', 'AbortError'))
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => {
      clearTimeout(timer)
      reject(new DOMException('Aborted', 'AbortError'))
    })
  })
}

function limitHelp(chain: Provider[]): string {
  const missing = BACKUP_ORDER.filter((p) => !chain.includes(p)).map((p) => PROVIDER_LABELS[p])
  return missing.length > 0
    ? `Add free ${missing.join(' and ')} keys in Settings so LLMRaki can switch to them instead of stopping.`
    : 'Turning on billing with any of these providers lifts the free limits.'
}

async function runChain<T>(
  settings: Settings,
  signal: AbortSignal,
  hooks: RateLimitHooks,
  attempt: (provider: Provider) => Promise<T>
): Promise<T> {
  const chain = providerChain(settings)
  let lastReason: LimitReason = 'rate'
  for (let round = 0; round <= MAX_WAIT_ROUNDS; round++) {
    const unavailable: { until: number; reason: LimitReason }[] = []
    const errors: string[] = []
    for (const provider of chain) {
      const cooling = coolingUntil.get(provider)
      if (cooling && cooling.until > Date.now()) {
        unavailable.push(cooling)
        continue
      }
      try {
        return await attempt(provider)
      } catch (err) {
        if (signal.aborted || err instanceof EffortRejectedError) throw err
        if (err instanceof LimitedError) {
          const entry = { until: err.until, reason: err.reason }
          if (provider !== 'gemini') coolingUntil.set(provider, entry)
          unavailable.push(entry)
          continue
        }
        // With nothing to fall back to, keep the provider's own, specific error.
        if (chain.length === 1) throw err
        errors.push(`${PROVIDER_LABELS[provider]}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    if (unavailable.length === 0) {
      throw new Error(errors.length === 1 ? errors[0] : `None of your AI providers could answer:\n${errors.join('\n')}`)
    }
    const soonest = unavailable.sort((a, b) => a.until - b.until)[0]
    lastReason = soonest.reason
    const seconds = Math.max(1, Math.ceil((soonest.until - Date.now()) / 1000))
    if (seconds > MAX_WAIT_SECONDS && soonest.reason === 'rate') {
      const names = chain.map((p) => PROVIDER_LABELS[p]).join(', ')
      throw new Error(`The free daily limit is used up on ${names}. ${limitHelp(chain)}`)
    }
    if (round === MAX_WAIT_ROUNDS) break
    hooks.onWait?.(seconds, soonest.reason)
    await sleep(seconds * 1000, signal)
  }
  throw new Error(
    lastReason === 'busy'
      ? `${chain.map((p) => PROVIDER_LABELS[p]).join(' and ')} stayed overloaded for a couple of minutes. Send your message again in a little while. ${limitHelp(chain)}`
      : `Still at the free limit after several waits. ${limitHelp(chain)}`
  )
}

// Sends an OpenAI-format request to OpenAI, Groq or Mistral, turning rate limits into LimitedError
// and oversized requests into TooLargeError so the chain can move on.
type CompatBody = Record<string, unknown> | ((model: string) => Record<string, unknown>)

// Models on a provider that answered "busy" recently, skipped until the time given, so a multi-step
// task goes straight to the stand-in instead of knocking on a full server at every step.
const modelCoolingUntil = new Map<string, number>()
const MODEL_COOLDOWN_MS = 60_000

// The chosen model first; while its server is busy, each stand-in in turn (Kimi → MiniMax on NVIDIA),
// unless backups are turned off in Settings. Resolves with the model that actually answered.
async function compatFetch(
  provider: CompatProvider,
  settings: Settings,
  body: CompatBody,
  signal: AbortSignal
): Promise<{ response: Response; applied: AppliedEffort; model: string }> {
  const chosen = modelFor(settings, provider)
  const all = [chosen, ...(settings.fallback !== false ? fallbackModelsFor(provider, chosen) : [])]
  const ready = all.filter((m) => (modelCoolingUntil.get(`${provider}:${m}`) ?? 0) <= Date.now())
  const models = ready.length > 0 ? ready : all
  let lastLimit: LimitedError | null = null
  for (const [i, model] of models.entries()) {
    try {
      const sent = await compatFetchModel(provider, settings, model, typeof body === 'function' ? body(model) : body, signal)
      modelCoolingUntil.delete(`${provider}:${model}`)
      return { ...sent, model }
    } catch (err) {
      // Only a busy or rate-limited server moves on to the next model; any other error is the answer.
      if (!(err instanceof LimitedError) || i === models.length - 1) throw err
      modelCoolingUntil.set(`${provider}:${model}`, Math.max(err.until, Date.now() + MODEL_COOLDOWN_MS))
      lastLimit = err
    }
  }
  throw lastLimit ?? new Error(`${PROVIDER_LABELS[provider]} couldn't take this request.`)
}

async function compatFetchModel(
  provider: CompatProvider,
  settings: Settings,
  model: string,
  body: Record<string, unknown>,
  signal: AbortSignal
): Promise<{ response: Response; applied: AppliedEffort }> {
  const key = COMPAT[provider].key(settings)
  if (!key && provider !== 'qwen') throw new Error(`No ${PROVIDER_LABELS[provider]} API key set. Add one in Settings.`)
  if (provider === 'qwen' && !qwenBase(settings)) throw new Error('No Qwen server address set. Add it in Settings.')
  // reasoning_effort goes in only when this exact model documents a value for the chosen level.
  const record = findModel(provider, model)
  const floor = record.capabilities.minOutputTokens
  const { body: withLevel, applied } = withEffort(
    // Room for the model's reasoning as well as the answer, when the provider recommends it.
    { model, ...body, ...(floor ? { max_tokens: floor } : {}) },
    record,
    effortLevel(settings)
  )
  let response: Response
  try {
    response = await fetch(COMPAT[provider].url(settings), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify(withLevel),
      signal
    })
  } catch (err) {
    if (signal.aborted) throw err
    if (provider === 'qwen') {
      throw new Error(`Couldn't reach your Qwen server at ${qwenBase(settings)}. Check that it's running (for example "vllm serve Qwen/Qwen3.8-27B") and the address in Settings.`)
    }
    // A dropped connection: treat like a busy server and retry shortly.
    throw new LimitedError(provider, Date.now() + busyDelaySeconds(provider) * 1000, 'busy')
  }
  if (response.ok) {
    clearBusy(provider)
    return { response, applied }
  }
  const text = await response.clone().text().catch(() => '')
  if (isEffortRejection(response.status, text, applied)) {
    throw new EffortRejectedError(effortRejectionMessage(provider, model, applied, text))
  }
  const credit = outOfCreditMessage(provider, response.status, text)
  if (credit) throw new Error(credit)
  if (response.status === 413 || /request too large|context.length|maximum context|too many tokens/i.test(text)) {
    throw new TooLargeError(`${PROVIDER_LABELS[provider]} can't take a request this large on its free tier.`)
  }
  if (response.status === 429) {
    const seconds = parseRetrySeconds(text, response.headers.get('retry-after')) ?? 30
    throw new LimitedError(provider, Date.now() + seconds * 1000, 'rate')
  }
  if (isTransientStatus(response.status)) {
    throw new LimitedError(provider, Date.now() + busyDelaySeconds(provider) * 1000, 'busy')
  }
  throw new Error(await describeError(PROVIDER_LABELS[provider], response))
}

async function* readLines(response: Response): AsyncGenerator<string> {
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) yield line
  }
  if (buffer) yield buffer
}

async function ollamaFetch(path: string, body: object, signal: AbortSignal): Promise<Response> {
  let response: Response
  try {
    response = await fetch(`${OLLAMA_BASE_URL}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal
    })
  } catch (err) {
    if (signal.aborted) throw err
    throw new Error(OLLAMA_UNREACHABLE)
  }
  // Ollama refuses requests from origins it doesn't recognise, and browser extensions aren't on its default list.
  if (response.status === 403) {
    throw new Error(
      'Ollama blocked the request from this extension. Set the environment variable OLLAMA_ORIGINS=chrome-extension://* and restart Ollama.'
    )
  }
  return response
}

// An Ollama /api/chat request with the model's `think` value added when Ollama reports one for the
// chosen level. A refusal of that value is reported as an effort problem.
async function ollamaChat(
  settings: Settings,
  body: Record<string, unknown>,
  signal: AbortSignal
): Promise<{ response: Response; applied: AppliedEffort }> {
  const model = settings.ollamaModel
  const { body: withLevel, applied } = withEffort({ model, ...body }, await ollamaModelRecord(model), effortLevel(settings))
  const response = await ollamaFetch('/api/chat', withLevel, signal)
  if (!response.ok) {
    const text = await response.clone().text().catch(() => '')
    if (isEffortRejection(response.status, text, applied)) {
      throw new EffortRejectedError(effortRejectionMessage('ollama', model, applied, text))
    }
  }
  return { response, applied }
}

// ---- Attached images, in each provider's format ----

// Whether the provider's configured model can look at images. Groq's default models are text-only;
// a request with images skips such a provider and moves along the chain.
function supportsImages(provider: Provider, settings: Settings): boolean {
  const known = findModel(provider, modelFor(settings, provider)).capabilities.vision
  if (known !== 'unknown') return known === 'yes'
  const model = modelFor(settings, provider).toLowerCase()
  if (provider === 'groq') return /llama-4|vision|scout|maverick/.test(model)
  if (provider === 'mistral') return /small|medium|large|pixtral|ministral/.test(model)
  return true
}

function requireImageSupport(provider: Provider, settings: Settings, hasImages: boolean): void {
  if (hasImages && !supportsImages(provider, settings)) {
    throw new Error(`${PROVIDER_LABELS[provider]} (${modelFor(settings, provider)}) can't look at images.`)
  }
}

function geminiUserParts(text: string, images?: WireImage[]): Record<string, unknown>[] {
  return [...(images ?? []).map((i) => ({ inlineData: { mimeType: i.mimeType, data: i.data } })), { text }]
}

function compatUserMessage(provider: Provider, text: string, images?: WireImage[]): Record<string, unknown> {
  if (!images?.length) return { role: 'user', content: text }
  if (provider === 'ollama') return { role: 'user', content: text, images: images.map((i) => i.data) }
  return {
    role: 'user',
    content: [
      { type: 'text', text },
      ...images.map((i) => {
        const url = `data:${i.mimeType};base64,${i.data}`
        // Mistral takes the data URL as a plain string; OpenAI and Groq wrap it in an object.
        return { type: 'image_url', image_url: provider === 'mistral' ? url : { url } }
      })
    ]
  }
}

function compatWire(provider: Provider, wire: WireMessage[]): Record<string, unknown>[] {
  return wire.map((m) => (m.role === 'user' ? compatUserMessage(provider, m.content, m.images) : { role: m.role, content: m.content }))
}

// ---- Streaming chat (Ask mode) ----

// Opens the stream (so rate limits surface before any text arrives) and returns its text chunks.
async function openStream(
  provider: Provider,
  settings: Settings,
  wire: WireMessage[],
  signal: AbortSignal,
  hooks: RateLimitHooks
): Promise<AsyncGenerator<string>> {
  requireImageSupport(provider, settings, wire.some((m) => m.images?.length))
  if (provider === 'gemini') {
    const system = wire.filter((m) => m.role === 'system').map((m) => ({ text: m.content }))
    const contents = wire
      .filter((m) => m.role !== 'system')
      .map((m) =>
        m.role === 'assistant' ? { role: 'model', parts: [{ text: m.content }] } : { role: 'user', parts: geminiUserParts(m.content, m.images) }
      )
    const level = effortLevel(settings)
    // Each fallback model gets its own documented thinking level (or none).
    const forModel = (m: string) => withEffort<Record<string, unknown>>({ systemInstruction: { parts: system }, contents }, findModel('gemini', m), level)
    const { response, model } = await geminiRequest(
      settings,
      (m) => `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m)}:streamGenerateContent?alt=sse`,
      (m: string) => forModel(m).body,
      signal,
      (m) => forModel(m).applied
    )
    hooks.onAnswer?.('gemini', model, forModel(model).applied)
    return (async function* () {
      let usage: unknown
      for await (const line of readLines(response)) {
        const trimmed = line.trim()
        if (!trimmed.startsWith('data:')) continue
        try {
          const chunk = JSON.parse(trimmed.slice(5))
          if (chunk.usageMetadata) usage = chunk.usageMetadata
          const parts = chunk.candidates?.[0]?.content?.parts ?? []
          for (const part of parts) if (typeof part.text === 'string' && !part.thought) yield part.text
        } catch {}
      }
      geminiUsage(usage, hooks)
    })()
  }

  if (provider === 'ollama') {
    const { response, applied } = await ollamaChat(settings, { messages: compatWire('ollama', wire), stream: true }, signal)
    if (!response.ok || !response.body) throw new Error(await describeError('Ollama', response))
    hooks.onAnswer?.('ollama', settings.ollamaModel, applied)
    return (async function* () {
      for await (const line of readLines(response)) {
        if (!line.trim()) continue
        let parsed: { error?: string; message?: { content?: string }; done?: boolean; prompt_eval_count?: number; eval_count?: number }
        try {
          parsed = JSON.parse(line)
        } catch {
          continue
        }
        if (parsed.error) throw new Error(`Ollama error: ${parsed.error}`)
        if (parsed.message?.content) yield parsed.message.content
        if (parsed.done) {
          hooks.onUsage?.(parsed.prompt_eval_count, parsed.eval_count)
          return
        }
      }
    })()
  }

  const { response, applied, model: answeredBy } = await compatFetch(
    provider,
    settings,
    // OpenAI-style servers only report token usage on a stream when asked; Groq and Mistral include it anyway.
    {
      messages: compatWire(provider, wire),
      stream: true,
      ...(provider === 'openai' || provider === 'minimax' || provider === 'qwen' ? { stream_options: { include_usage: true } } : {})
    },
    signal
  )
  hooks.onAnswer?.(provider, answeredBy, applied)
  // Qwen servers without a reasoning parser put the reasoning in the answer text; MiniMax and
  // parser-enabled servers send it separately (reasoning_content), which is never shown.
  const filter = provider === 'qwen' ? new ThinkingFilter() : null
  return (async function* () {
    let usage: unknown
    try {
      for await (const line of readLines(response)) {
        const trimmed = line.trim()
        if (!trimmed.startsWith('data:')) continue
        const data = trimmed.slice(5).trim()
        if (data === '[DONE]') break
        try {
          const chunk = JSON.parse(data)
          // Groq reports usage under x_groq on the last chunk; the others under usage.
          if (chunk.usage || chunk.x_groq?.usage) usage = chunk.usage ?? chunk.x_groq.usage
          const delta = chunk.choices?.[0]?.delta
          if (delta?.reasoning_content) filter?.separateReasoning()
          const text = delta?.content ? (filter ? filter.push(delta.content) : delta.content) : ''
          if (text) yield text
        } catch {}
      }
      const rest = filter?.flush()
      if (rest) yield rest
    } finally {
      compatUsage(usage, hooks)
    }
  })()
}

export async function* streamChat(
  settings: Settings,
  messages: ChatMessage[],
  signal: AbortSignal,
  hooks: RateLimitHooks = {}
): AsyncGenerator<string> {
  const wire = protectWire(toWireMessages(messages), hooks)
  const stream = await runChain(settings, signal, hooks, (provider) => openStream(provider, settings, wire, signal, hooks))
  yield* stream
}

// ---- Tool calling (Edit / Auto mode) ----

export interface ToolCall {
  // LLMRaki's own id (9 letters/digits, which every provider accepts); providerId is Gemini's, if it gave one.
  id: string
  providerId?: string
  name: string
  args: Record<string, unknown>
}

export interface ToolResult {
  call: ToolCall
  output: string
}

// A provider-neutral record of the agent's conversation, so a run can move between providers.
export type Turn =
  | { role: 'user'; text: string; images?: WireImage[] }
  | {
      role: 'assistant'
      text: string
      calls: ToolCall[]
      gemini?: { model: string; parts: Record<string, unknown>[] }
      // The model's reasoning (never shown), sent back only to the same provider and model when it requires that.
      reasoning?: { provider: Provider; model: string; text: string }
    }
  // userNote: messages the user sent while the run was going, read by the model at its next step.
  | { role: 'tool'; results: ToolResult[]; userNote?: string }

export interface ToolDef {
  name: string
  description: string
  parameters: Record<string, unknown>
}

function newCallId(): string {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
  let id = ''
  for (let i = 0; i < 9; i++) id += chars[Math.floor(Math.random() * chars.length)]
  return id
}

function safeParse(json: string): Record<string, unknown> {
  try {
    return JSON.parse(json || '{}')
  } catch {
    return {}
  }
}

// Tool results that carry a page snapshot start with (or contain) these labels, so they can be found
// without relying on the snapshot's JSON shape (Chrome may reorder its keys).
export const SNAPSHOT_LABEL = 'Page snapshot: '
export const AFTER_ACTION_LABEL = 'The page now: '

function hasSnapshot(output: string): boolean {
  return output.startsWith(SNAPSHOT_LABEL) || output.includes(AFTER_ACTION_LABEL)
}

// Page snapshots are by far the largest part of a run. Only the latest one matters for the next
// step, so older ones are replaced with a short note — this keeps requests within free-tier size
// caps (Groq's is 8K tokens a minute) and saves quota everywhere.
function compactTurns(turns: Turn[]): Turn[] {
  let lastSnapshot = -1
  turns.forEach((t, i) => {
    if (t.role === 'tool' && t.results.some((r) => hasSnapshot(r.output))) lastSnapshot = i
  })
  return turns.map((t, i) =>
    t.role === 'tool' && i < lastSnapshot
      ? {
          ...t,
          results: t.results.map((r) => ({
            ...r,
            output: r.output.startsWith(SNAPSHOT_LABEL)
              ? '[Older page snapshot removed to save space — use the latest one.]'
              : r.output.includes(AFTER_ACTION_LABEL)
                ? r.output.slice(0, r.output.indexOf(AFTER_ACTION_LABEL)) + '[The page changed afterwards; see the latest snapshot.]'
                : r.output
          }))
        }
      : t
  )
}

// Google documents this value for replaying tool-call turns that came from a different model or provider.
const SKIP_SIGNATURE_CHECK = 'skip_thought_signature_validator'

function geminiContents(turns: Turn[], model: string): Record<string, unknown>[] {
  return turns.map((t) => {
    if (t.role === 'user') return { role: 'user', parts: geminiUserParts(t.text, t.images) }
    if (t.role === 'tool') {
      return {
        role: 'user',
        parts: [
          ...t.results.map((r) => ({
            functionResponse: {
              ...(r.call.providerId ? { id: r.call.providerId } : {}),
              name: r.call.name,
              response: { result: r.output }
            }
          })),
          ...(t.userNote ? [{ text: t.userNote }] : [])
        ]
      }
    }
    if (t.gemini) {
      // Gemini's own turn: replay it as given; its signatures are only valid for the model that wrote them.
      const parts =
        t.gemini.model === model
          ? t.gemini.parts
          : t.gemini.parts.map((p) => (p.thoughtSignature ? { ...p, thoughtSignature: SKIP_SIGNATURE_CHECK } : p))
      return { role: 'model', parts }
    }
    return {
      role: 'model',
      parts: [
        ...(t.text ? [{ text: t.text }] : []),
        ...t.calls.map((c) => ({ functionCall: { name: c.name, args: c.args }, thoughtSignature: SKIP_SIGNATURE_CHECK }))
      ]
    }
  })
}

function compatMessages(provider: Provider, system: string, turns: Turn[], model = ''): Record<string, unknown>[] {
  const messages: Record<string, unknown>[] = [{ role: 'system', content: system }]
  const replay = !!model && findModel(provider, model).capabilities.replayReasoning
  for (const t of turns) {
    if (t.role === 'user') messages.push(compatUserMessage(provider, t.text, t.images))
    else if (t.role === 'assistant') {
      const reasoning = replay && t.reasoning?.provider === provider && t.reasoning.model === model ? t.reasoning.text : ''
      messages.push({
        role: 'assistant',
        content: t.text,
        ...(reasoning ? { reasoning_content: reasoning } : {}),
        ...(t.calls.length > 0
          ? {
              tool_calls: t.calls.map((c) =>
                provider === 'ollama'
                  ? { function: { name: c.name, arguments: c.args } }
                  : { id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } }
              )
            }
          : {})
      })
    } else {
      for (const r of t.results) {
        if (provider === 'ollama') messages.push({ role: 'tool', tool_name: r.call.name, content: r.output })
        // Mistral wants the tool's name on its result; Groq rejects a name field on messages.
        else messages.push({ role: 'tool', tool_call_id: r.call.id, content: r.output, ...(provider === 'mistral' ? { name: r.call.name } : {}) })
      }
      if (t.userNote) messages.push({ role: 'user', content: t.userNote })
    }
  }
  return messages
}

async function callOnce(
  provider: Provider,
  settings: Settings,
  system: string,
  turns: Turn[],
  tools: ToolDef[],
  signal: AbortSignal,
  hooks: RateLimitHooks
): Promise<Extract<Turn, { role: 'assistant' }>> {
  const compact = compactTurns(turns)
  requireImageSupport(provider, settings, turns.some((t) => t.role === 'user' && !!t.images?.length))

  if (provider === 'gemini') {
    const level = effortLevel(settings)
    const forModel = (m: string) =>
      withEffort<Record<string, unknown>>(
        {
          systemInstruction: { parts: [{ text: system }] },
          contents: geminiContents(compact, m),
          tools: [{ functionDeclarations: tools }]
        },
        findModel('gemini', m),
        level
      )
    const { response, model } = await geminiRequest(
      settings,
      (m) => `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m)}:generateContent`,
      (m: string) => forModel(m).body,
      signal,
      (m) => forModel(m).applied
    )
    const json = await response.json()
    const content = json.candidates?.[0]?.content
    if (!content) throw new Error('Gemini returned no answer. Try rephrasing the request.')
    hooks.onAnswer?.('gemini', model, forModel(model).applied)
    geminiUsage(json.usageMetadata, hooks)
    const parts: Record<string, unknown>[] = content.parts ?? []
    return {
      role: 'assistant',
      text: parts
        .filter((p) => typeof p.text === 'string' && !p.thought)
        .map((p) => p.text)
        .join(''),
      calls: parts
        .filter((p) => p.functionCall)
        .map((p) => {
          const fc = p.functionCall as { id?: string; name: string; args?: Record<string, unknown> }
          return { id: newCallId(), providerId: fc.id, name: fc.name, args: fc.args ?? {} }
        }),
      gemini: { model, parts }
    }
  }

  const toolSpecs = tools.map((t) => ({ type: 'function', function: t }))
  let message: {
    content?: string | null
    reasoning_content?: string | null
    tool_calls?: { function: { name: string; arguments: string | Record<string, unknown> } }[]
  }
  let applied: AppliedEffort
  // The model that actually answered: the chosen one, or a stand-in while it was busy.
  let answeredBy = modelFor(settings, provider)
  if (provider === 'ollama') {
    const sent = await ollamaChat(settings, { messages: compatMessages('ollama', system, compact), tools: toolSpecs, stream: false }, signal)
    const response = sent.response
    applied = sent.applied
    if (!response.ok) {
      const error = await describeError('Ollama', response)
      if (/does not support tools/i.test(error)) {
        throw new Error(
          `${settings.ollamaModel} can't use page actions. Pick a model with tool support (for example llama3.2 or qwen2.5) in Settings, or use Ask mode.`
        )
      }
      throw new Error(error)
    }
    const json = await response.json()
    message = json.message ?? {}
    hooks.onUsage?.(json.prompt_eval_count, json.eval_count)
  } else {
    const sent = await compatFetch(
      provider,
      settings,
      // Built per model: a model's own earlier reasoning goes back only to that model.
      (model) => ({ messages: compatMessages(provider, system, compact, model), tools: toolSpecs }),
      signal
    )
    applied = sent.applied
    answeredBy = sent.model
    const json = await sent.response.json()
    message = json.choices?.[0]?.message ?? {}
    compatUsage(json.usage, hooks)
  }
  hooks.onAnswer?.(provider, answeredBy, applied)
  return {
    role: 'assistant',
    // Reasoning stays out of the answer (it may be inline on a self-hosted Qwen server).
    text: provider === 'qwen' ? stripThinking(message.content ?? '') : (message.content ?? ''),
    ...(message.reasoning_content && findModel(provider, answeredBy).capabilities.replayReasoning
      ? { reasoning: { provider, model: answeredBy, text: message.reasoning_content } }
      : {}),
    calls: (message.tool_calls ?? []).map((c) => ({
      id: newCallId(),
      name: c.function.name,
      args: typeof c.function.arguments === 'string' ? safeParse(c.function.arguments) : (c.function.arguments ?? {})
    }))
  }
}

export function callWithTools(
  settings: Settings,
  system: string,
  turns: Turn[],
  tools: ToolDef[],
  signal: AbortSignal,
  hooks: RateLimitHooks = {}
): Promise<Extract<Turn, { role: 'assistant' }>> {
  const safe = protectRun(system, turns, hooks)
  return runChain(settings, signal, hooks, (provider) => callOnce(provider, settings, safe.system, safe.turns, tools, signal, hooks))
}

export function wireToTurns(wire: WireMessage[]): Turn[] {
  return wire
    .filter((m) => m.role !== 'system')
    .map((m) => (m.role === 'user' ? { role: 'user', text: m.content, images: m.images } : { role: 'assistant', text: m.content, calls: [] }))
}

// ---- Key checks for the OpenAI-format providers ----

export type CompatKeyCheck = { ok: true; models: string[] } | { ok: false; error: string }

const MODEL_LIST_URL: Record<'groq' | 'mistral', string> = {
  groq: 'https://api.groq.com/openai/v1/models',
  mistral: 'https://api.mistral.ai/v1/models'
}

export async function checkCompatKey(provider: 'groq' | 'mistral', key: string): Promise<CompatKeyCheck> {
  if (!key.trim()) return { ok: false, error: 'Paste the key first.' }
  let response: Response
  try {
    response = await fetch(MODEL_LIST_URL[provider], {
      headers: { Authorization: `Bearer ${key.trim()}` },
      signal: AbortSignal.timeout(15_000)
    })
  } catch {
    return { ok: false, error: `Couldn't reach ${PROVIDER_LABELS[provider]}. Check your internet connection.` }
  }
  if (response.status === 401 || response.status === 403) {
    return { ok: false, error: `${PROVIDER_LABELS[provider]} says this key isn't valid. Copy it again from its console.` }
  }
  if (!response.ok) return { ok: false, error: `${PROVIDER_LABELS[provider]} returned an error (${response.status}). Try again in a moment.` }
  const data = await response.json()
  const models: string[] = (data.data ?? [])
    .filter((m: { id: string; capabilities?: { function_calling?: boolean } }) =>
      provider === 'mistral'
        ? m.capabilities?.function_calling !== false
        : !/whisper|guard|orpheus|tts|distil/i.test(m.id)
    )
    .map((m: { id: string }) => m.id)
  return { ok: true, models }
}

// MiniMax: there's no documented model-list endpoint, so a key is checked with one tiny Low-effort request.
export async function checkMinimaxKey(key: string, model: string): Promise<CompatKeyCheck> {
  if (!key.trim()) return { ok: false, error: 'Paste the key first.' }
  let response: Response
  try {
    response = await fetch(COMPAT.minimax.url({} as Settings), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.trim()}` },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Reply with OK.' }], reasoning_effort: 'low', max_tokens: 64 }),
      signal: AbortSignal.timeout(30_000)
    })
  } catch {
    return { ok: false, error: "Couldn't reach MiniMax. Check your internet connection." }
  }
  if (response.status === 401 || response.status === 403) return { ok: false, error: "MiniMax says this key isn't valid. Copy it again from the MiniMax console." }
  const credit = outOfCreditMessage('minimax', response.status, await response.clone().text().catch(() => ''))
  if (credit) return { ok: false, error: credit }
  if (!response.ok) return { ok: false, error: await describeError('MiniMax', response) }
  return { ok: true, models: ['MiniMax-M3.1-Flash', 'MiniMax-M3'] }
}

// NVIDIA NIM: a tiny Low-effort request checks the key and whether the endpoint takes the effort setting.
export async function checkNvidiaKey(key: string, model: string): Promise<CompatKeyCheck> {
  if (!key.trim()) return { ok: false, error: 'Paste the key first.' }
  const { body, applied } = withEffort(
    { model, messages: [{ role: 'user', content: 'Reply with OK.' }], max_tokens: 2048 },
    findModel('nvidia', model),
    'low'
  )
  let response: Response
  try {
    response = await fetch(COMPAT.nvidia.url({} as Settings), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.trim()}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(90_000)
    })
  } catch {
    return { ok: false, error: "Couldn't reach NVIDIA. Check your internet connection." }
  }
  const text = await response.clone().text().catch(() => '')
  if (response.status === 401 || response.status === 403) return { ok: false, error: "NVIDIA says this key isn't valid, or it can't use this model." }
  if (isEffortRejection(response.status, text, applied)) return { ok: false, error: effortRejectionMessage('nvidia', model, applied, text) }
  if (!response.ok) return { ok: false, error: await describeError('NVIDIA', response) }
  return { ok: true, models: [model] }
}

// A self-hosted Qwen server: vLLM and SGLang both list what they serve at /models.
export async function checkQwenServer(settings: Settings): Promise<CompatKeyCheck> {
  const base = qwenBase(settings)
  if (!base) return { ok: false, error: 'Enter the server address first, e.g. http://localhost:8000/v1.' }
  let response: Response
  try {
    response = await fetch(`${base}/models`, {
      headers: settings.qwenKey ? { Authorization: `Bearer ${settings.qwenKey}` } : {},
      signal: AbortSignal.timeout(10_000)
    })
  } catch {
    return { ok: false, error: `Nothing answered at ${base}. Start the server (for example "vllm serve Qwen/Qwen3.8-27B") and check the address.` }
  }
  if (response.status === 401 || response.status === 403) return { ok: false, error: 'The server refused the key.' }
  if (!response.ok) return { ok: false, error: await describeError('Qwen server', response) }
  const data = await response.json().catch(() => ({}))
  const models: string[] = (data.data ?? []).map((m: { id: string }) => m.id)
  if (models.length === 0) return { ok: false, error: 'The server answered but lists no models.' }
  return { ok: true, models }
}

export const PREFERRED_MODELS: Record<'groq' | 'mistral', string[]> = {
  groq: ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-20b'],
  mistral: ['mistral-small-latest', 'mistral-medium-latest', 'ministral-8b-latest']
}

export function pickCompatModel(provider: 'groq' | 'mistral', models: string[], current: string): string {
  if (models.includes(current)) return current
  return PREFERRED_MODELS[provider].find((m) => models.includes(m)) ?? models[0] ?? current
}
