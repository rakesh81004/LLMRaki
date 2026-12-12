// MiniMax, a self-hosted Qwen server and OpenAI, over the OpenAI chat-completions format: streaming
// chat, and a backend for the coding agent. The agent loop works in Gemini's content format, so
// this file translates its requests to chat-completions messages and the answers back.
import { ipcMain, BrowserWindow } from 'electron'
import {
  effortRejectionMessage,
  fallbackModelsFor,
  findModel,
  isBusyStatus,
  isEffortRejection,
  outOfCreditMessage,
  PROVIDER_NAMES,
  recordCall,
  recordUsage,
  stripThinking,
  ThinkingFilter,
  withEffort,
  type AppliedEffort,
  type FixedEffort
} from '../../../shared/modelCatalog'
import {
  cancelAgentRequest,
  runGeminiAgent,
  sleepUnlessAborted,
  type AgentBackend,
  type GeminiGenerateResponse,
  type GeminiPart
} from './gemini'
import { safeArgs, toChatConversation, toChatTools } from './chatTranslate'
import { failRun, finishRun, startRun, type ChatOptions } from './modelRun'
import type { ChatMessage } from './openai'
import { getCompatConfig, getCompatKey, getDecryptedApiKey, getModel } from './settings'

type AgentMode = 'ask' | 'edit' | 'auto'
export type CompatId = 'minimax' | 'qwen' | 'openai' | 'nvidia'

interface Endpoint {
  providerId: CompatId
  url: string
  key: string | null
  model: string
}

const activeRequests = new Map<string, AbortController>()

async function endpointFor(providerId: CompatId): Promise<Endpoint | { error: string }> {
  if (providerId === 'openai') {
    const key = await getDecryptedApiKey()
    if (!key) return { error: 'No OpenAI API key set. Add one in Settings.' }
    return { providerId, url: 'https://api.openai.com/v1/chat/completions', key, model: await getModel() }
  }
  const config = await getCompatConfig(providerId)
  const key = await getCompatKey(providerId)
  if (providerId === 'minimax' && !key) return { error: 'No MiniMax API key set. Add one in Settings.' }
  if (providerId === 'nvidia' && !key) {
    return { error: 'No NVIDIA API key set. Get a free one at build.nvidia.com (API Keys) and add it in Settings.' }
  }
  if (providerId === 'qwen' && !config.baseUrl) return { error: 'No Qwen server address set. Add it in Settings.' }
  return { providerId, url: `${config.baseUrl}/chat/completions`, key, model: config.model }
}

function headers(endpoint: Endpoint): Record<string, string> {
  return { 'Content-Type': 'application/json', ...(endpoint.key ? { Authorization: `Bearer ${endpoint.key}` } : {}) }
}

function unreachable(endpoint: Endpoint, err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  if (endpoint.providerId === 'qwen' && /fetch failed|ECONNREFUSED/i.test(message)) {
    return `Couldn't reach your Qwen server at ${endpoint.url.replace(/\/chat\/completions$/, '')}. Check that it's running (for example "vllm serve Qwen/Qwen3.8-27B") and the address in Settings.`
  }
  return message
}

function toChatMessages(messages: ChatMessage[]): Record<string, unknown>[] {
  return messages.map((m) =>
    !m.images?.length
      ? { role: m.role, content: m.content }
      : {
          role: m.role,
          content: [
            ...(m.content ? [{ type: 'text', text: m.content }] : []),
            ...m.images.map((img) => ({ type: 'image_url', image_url: { url: `data:${img.mimeType};base64,${img.data}` } }))
          ]
        }
  )
}

// ---- Busy servers ----

// A free or shared endpoint (NVIDIA NIM especially) often answers "busy" (503) or "too many
// requests" (429) for a moment. Those are retried after a pause — 5s, 10s, 20s, 30s, 30s, or the
// server's own Retry-After up to a minute — about a minute and a half in all before giving up.
const BUSY_WAITS_S = [5, 10, 20, 30, 30]
// A model with a stand-in (Kimi → MiniMax on NVIDIA) gets one short retry, then hands over.
const BEFORE_FALLBACK_WAITS_S = [5]

async function postWithBusyRetry(
  endpoint: Endpoint,
  body: string,
  signal: AbortSignal,
  onWait?: (seconds: number) => void,
  waits: number[] = BUSY_WAITS_S
): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(endpoint.url, { method: 'POST', headers: headers(endpoint), body, signal })
    if (!isBusyStatus(response.status) || attempt >= waits.length) return response
    // An account that's out of credit won't recover by waiting.
    if (outOfCreditMessage(endpoint.providerId, response.status, await response.clone().text().catch(() => ''))) return response
    const suggested = Number(response.headers.get('retry-after'))
    const wait = Number.isFinite(suggested) && suggested > 0 ? Math.min(60, Math.ceil(suggested)) : waits[attempt]
    onWait?.(wait)
    await sleepUnlessAborted(wait * 1000, signal)
  }
}

// The message for a server that stayed busy through every retry (and every stand-in model).
function busyMessage(endpoint: Endpoint, status: number, models: string[] = [endpoint.model]): string | null {
  if (!isBusyStatus(status)) return null
  const name = PROVIDER_NAMES[endpoint.providerId]
  return (
    `${name} stayed ${status === 429 ? 'at its rate limit' : 'busy'} (${status}) for about a minute and a half, so ${models.join(' and ')} couldn't answer. ` +
    (endpoint.providerId === 'nvidia'
      ? "NVIDIA's free capacity is shared and fills up at busy times — try again shortly, or pick another model."
      : 'Try again shortly, or pick another model.')
  )
}

// ---- Streaming chat ----

async function streamCompatChat(
  win: BrowserWindow,
  requestId: string,
  endpoint: Endpoint,
  messages: ChatMessage[],
  options?: ChatOptions
): Promise<void> {
  const channel = (suffix: string): string => `ai:${suffix}:${requestId}`
  const controller = new AbortController()
  activeRequests.set(requestId, controller)
  const run = await startRun(endpoint.providerId, endpoint.model, messages, options, false)
  const fail = (message: string): void => {
    failRun(run, message)
    win.webContents.send(channel('error'), message)
  }
  // Qwen servers without a reasoning parser put the reasoning in the answer text; it's filtered out.
  const filter = endpoint.providerId === 'qwen' ? new ThinkingFilter() : null

  try {
    if (run.problem) {
      fail(run.problem)
      return
    }
    // The chosen model first; while its server is busy, each stand-in in turn. The last one waits
    // out a busy server itself.
    const models = [endpoint.model, ...fallbackModelsFor(endpoint.providerId, endpoint.model)]
    const onWait = (seconds: number): void => {
      win.webContents.send(channel('rateLimited'), seconds)
    }
    let response: Response | undefined
    let applied: AppliedEffort | undefined
    let usedModel = endpoint.model
    for (const [i, model] of models.entries()) {
      const record = findModel(endpoint.providerId, model)
      const built = withEffort(
        {
          model,
          messages: toChatMessages(messages),
          stream: true,
          stream_options: { include_usage: true },
          // Room for the model's reasoning as well as the answer, when the provider recommends it.
          ...(record.capabilities.minOutputTokens ? { max_tokens: record.capabilities.minOutputTokens } : {})
        },
        record,
        run.level
      )
      applied = built.applied
      usedModel = model
      const last = i === models.length - 1
      try {
        response = await postWithBusyRetry(endpoint, JSON.stringify(built.body), controller.signal, onWait, last ? BUSY_WAITS_S : BEFORE_FALLBACK_WAITS_S)
      } catch (err) {
        if (controller.signal.aborted) throw err
        fail(unreachable(endpoint, err))
        return
      }
      if (last || !isBusyStatus(response.status)) break
    }
    if (!response || !applied) return
    if (!response.ok || !response.body) {
      const text = await response.text().catch(() => '')
      fail(
        outOfCreditMessage(endpoint.providerId, response.status, text) ??
          busyMessage(endpoint, response.status, models) ??
          (isEffortRejection(response.status, text, applied)
            ? effortRejectionMessage(endpoint.providerId, usedModel, applied, text)
            : `${PROVIDER_NAMES[endpoint.providerId]} error (${response.status}): ${text}`)
      )
      return
    }
    recordCall(run.trace, endpoint.providerId, usedModel, applied)
    // Said in the chat, and recorded as a fallback in the reply's details.
    if (usedModel !== endpoint.model) win.webContents.send(channel('modelSwitched'), usedModel)

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    const send = (text: string): void => {
      if (text) win.webContents.send(channel('chunk'), text)
    }
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed.startsWith('data:')) continue
        const data = trimmed.slice(5).trim()
        if (!data || data === '[DONE]') continue
        try {
          const parsed = JSON.parse(data)
          if (parsed.usage) recordUsage(run.trace, parsed.usage.prompt_tokens, parsed.usage.completion_tokens)
          const delta = parsed.choices?.[0]?.delta
          // Reasoning sent separately (MiniMax, servers with a reasoning parser) is never shown.
          if (delta?.reasoning_content) filter?.separateReasoning()
          if (delta?.content) send(filter ? filter.push(delta.content) : delta.content)
        } catch {}
      }
    }
    if (filter) send(filter.flush())
    win.webContents.send(channel('done'))
  } catch (err) {
    if (controller.signal.aborted) win.webContents.send(channel('done'))
    else fail(unreachable(endpoint, err))
  } finally {
    activeRequests.delete(requestId)
    finishRun(win, requestId, run, controller.signal.aborted)
  }
}

// ---- Agent backend: Gemini-format contents ⇄ chat-completions messages ----

function compatBackend(endpoint: Endpoint, onWait?: (seconds: number) => void): AgentBackend {
  return {
    providerId: endpoint.providerId,
    preferredModel: endpoint.model,
    candidates: async () => [endpoint.model, ...fallbackModelsFor(endpoint.providerId, endpoint.model)],
    call: async (model, contents, systemInstruction, tools, signal, level: FixedEffort) => {
      const record = findModel(endpoint.providerId, model)
      const { body, applied } = withEffort(
        {
          model,
          messages: toChatConversation(contents, systemInstruction, !!record.capabilities.replayReasoning),
          ...(tools ? { tools: toChatTools(tools) } : {}),
          ...(record.capabilities.minOutputTokens ? { max_tokens: record.capabilities.minOutputTokens } : {})
        },
        record,
        level
      )
      let response: Response
      try {
        const candidates = [endpoint.model, ...fallbackModelsFor(endpoint.providerId, endpoint.model)]
        const last = model === candidates[candidates.length - 1]
        response = await postWithBusyRetry(endpoint, JSON.stringify(body), signal, onWait, last ? BUSY_WAITS_S : BEFORE_FALLBACK_WAITS_S)
      } catch (err) {
        if (signal.aborted) throw err
        return { ok: false, status: 0, text: unreachable(endpoint, err), applied }
      }
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        return {
          ok: false,
          status: response.status,
          text: outOfCreditMessage(endpoint.providerId, response.status, text) ?? busyMessage(endpoint, response.status, [model]) ?? text,
          applied
        }
      }
      const json = await response.json()
      const choice = json.choices?.[0]
      const message = choice?.message ?? {}
      const text = endpoint.providerId === 'qwen' ? stripThinking(message.content ?? '') : (message.content ?? '')
      const parts: GeminiPart[] = [
        // Kept (never shown) for providers that need it sent back on the next step.
        ...(record.capabilities.replayReasoning && message.reasoning_content ? [{ reasoningContent: String(message.reasoning_content) }] : []),
        ...(text ? [{ text }] : []),
        ...((message.tool_calls ?? []) as { function: { name: string; arguments: unknown } }[]).map((c) => ({
          functionCall: { name: c.function.name, args: safeArgs(c.function.arguments) }
        }))
      ]
      const data: GeminiGenerateResponse & { usageMetadata?: unknown } = {
        candidates: [{ content: { parts }, finishReason: choice?.finish_reason === 'content_filter' ? 'SAFETY' : choice?.finish_reason }],
        usageMetadata: json.usage ? { promptTokenCount: json.usage.prompt_tokens, candidatesTokenCount: json.usage.completion_tokens } : undefined
      }
      return { ok: true, data, applied: applied as AppliedEffort }
    }
  }
}

export function registerCompatHandlers(): void {
  ipcMain.handle(
    'compat:sendMessage',
    async (event, requestId: string, providerId: CompatId, messages: ChatMessage[], rootFolder?: string | null, mode?: AgentMode, options?: ChatOptions) => {
      const win = BrowserWindow.fromWebContents(event.sender)
      if (!win) return
      if (providerId !== 'minimax' && providerId !== 'qwen' && providerId !== 'openai' && providerId !== 'nvidia') {
        win.webContents.send(`ai:error:${requestId}`, `Unknown provider: ${String(providerId)}`)
        return
      }
      const endpoint = await endpointFor(providerId)
      if ('error' in endpoint) {
        win.webContents.send(`ai:error:${requestId}`, endpoint.error)
        return
      }
      // With a project open, the same coding agent as Gemini's runs on this model.
      const onWait = (seconds: number): void => win.webContents.send(`ai:rateLimited:${requestId}`, seconds)
      if (rootFolder) void runGeminiAgent(win, requestId, messages, rootFolder, mode ?? 'ask', options, compatBackend(endpoint, onWait))
      else void streamCompatChat(win, requestId, endpoint, messages, options)
    }
  )

  ipcMain.handle('compat:cancel', async (_e, requestId: string) => {
    activeRequests.get(requestId)?.abort()
    cancelAgentRequest(requestId)
  })

  // NVIDIA: a tiny Low-effort request checks the key and whether the endpoint takes the effort setting.
  ipcMain.handle('compat:checkNvidia', async (): Promise<{ ok: boolean; error?: string }> => {
    const endpoint = await endpointFor('nvidia')
    if ('error' in endpoint) return { ok: false, error: endpoint.error }
    const record = findModel('nvidia', endpoint.model)
    const { body, applied } = withEffort(
      { model: endpoint.model, messages: [{ role: 'user', content: 'Reply with OK.' }], max_tokens: 2048 },
      record,
      'low'
    )
    try {
      const response = await fetch(endpoint.url, { method: 'POST', headers: headers(endpoint), body: JSON.stringify(body), signal: AbortSignal.timeout(90_000) })
      const text = await response.text().catch(() => '')
      if (response.status === 401 || response.status === 403) return { ok: false, error: "NVIDIA says this key isn't valid, or it can't use this model." }
      if (isEffortRejection(response.status, text, applied)) return { ok: false, error: effortRejectionMessage('nvidia', endpoint.model, applied, text) }
      if (!response.ok) return { ok: false, error: `NVIDIA error (${response.status}): ${text.slice(0, 200)}` }
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  // vLLM and SGLang list the models they serve at /models.
  ipcMain.handle('compat:listQwenModels', async (): Promise<{ ok: boolean; models: string[]; error?: string }> => {
    const endpoint = await endpointFor('qwen')
    if ('error' in endpoint) return { ok: false, models: [], error: endpoint.error }
    const base = endpoint.url.replace(/\/chat\/completions$/, '')
    try {
      const response = await fetch(`${base}/models`, { headers: headers(endpoint), signal: AbortSignal.timeout(10_000) })
      if (!response.ok) return { ok: false, models: [], error: `The server answered with ${response.status}.` }
      const data = await response.json()
      return { ok: true, models: (data.data ?? []).map((m: { id: string }) => m.id) }
    } catch (err) {
      return { ok: false, models: [], error: unreachable(endpoint, err) }
    }
  })

  // MiniMax has no documented model-list endpoint, so a key is checked with one tiny Low-effort request.
  ipcMain.handle('compat:checkMinimax', async (): Promise<{ ok: boolean; error?: string }> => {
    const endpoint = await endpointFor('minimax')
    if ('error' in endpoint) return { ok: false, error: endpoint.error }
    try {
      const response = await fetch(endpoint.url, {
        method: 'POST',
        headers: headers(endpoint),
        body: JSON.stringify({ model: endpoint.model, messages: [{ role: 'user', content: 'Reply with OK.' }], reasoning_effort: 'low', max_tokens: 64 }),
        signal: AbortSignal.timeout(30_000)
      })
      if (response.status === 401 || response.status === 403) return { ok: false, error: "MiniMax says this key isn't valid." }
      const credit = outOfCreditMessage('minimax', response.status, await response.clone().text().catch(() => ''))
      if (credit) return { ok: false, error: credit }
      if (!response.ok) return { ok: false, error: `MiniMax error (${response.status}): ${(await response.text().catch(() => '')).slice(0, 200)}` }
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })
}
