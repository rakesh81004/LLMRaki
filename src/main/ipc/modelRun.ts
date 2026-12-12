import type { BrowserWindow } from 'electron'
import {
  classifyTask,
  effortForTask,
  EFFORT_LABELS,
  findModel,
  isEffortPreference,
  nearestSupportedEffort,
  newTrace,
  unsupportedEffortError,
  type EffortPreference,
  type FixedEffort,
  type ModelExecutionTrace,
  type ProviderId
} from '../../../shared/modelCatalog'
import type { ChatMessage } from './openai'
import { getEffort } from './settings'

// Per-request options from the chat panel. Only the effort preference is taken from the renderer —
// which parameter that maps to is decided here, from the catalogue, never from the renderer.
export interface ChatOptions {
  effort?: EffortPreference
}

export interface ModelRun {
  level: FixedEffort
  trace: ModelExecutionTrace
  startedAt: number
  // Set when the chosen effort level isn't supported by the chosen model: the request must not be sent.
  problem?: string
}

function lastUserText(messages: ChatMessage[]): { text: string; images: number; contextChars: number } {
  const last = [...messages].reverse().find((m) => m.role === 'user')
  const context = messages.filter((m) => m.role !== 'system').reduce((n, m) => n + m.content.length, 0)
  return { text: last?.content ?? '', images: last?.images?.length ?? 0, contextChars: context - (last?.content.length ?? 0) }
}

// Resolves the effort level for one request (request override → user default) and starts its trace.
export async function startRun(
  providerId: ProviderId,
  modelId: string,
  messages: ChatMessage[],
  options: ChatOptions | undefined,
  usesTools: boolean
): Promise<ModelRun> {
  const requested: EffortPreference = isEffortPreference(options?.effort) ? options!.effort! : await getEffort()
  const last = lastUserText(messages)
  const task = classifyTask({ text: last.text, imageCount: last.images, contextChars: last.contextChars, usesTools })
  let level = requested === 'auto' ? effortForTask(task) : requested
  // Ollama's support is only known once Ollama is asked, at request time; every other provider is checked here.
  const record = providerId === 'ollama' ? null : findModel(providerId, modelId)
  let problem: string | undefined
  let snapped: string | undefined
  if (record && requested === 'auto') {
    const nearest = nearestSupportedEffort(level, record)
    if (nearest !== level) snapped = `${EFFORT_LABELS[level]} isn't supported by ${record.displayName}, so ${EFFORT_LABELS[nearest]} was used`
    level = nearest
  } else if (record) {
    problem = unsupportedEffortError(level, record) ?? undefined
  }
  const trace = newTrace({
    requestedProviderId: providerId,
    requestedModelId: modelId,
    requestedEffort: requested,
    resolvedEffort: level,
    ...(requested === 'auto'
      ? {
          routing: {
            category: task.category,
            complexity: task.complexity,
            confidence: task.confidence,
            reason: task.reason,
            ...(snapped ? { modelReason: snapped } : {})
          }
        }
      : {})
  })
  return { level, trace, startedAt: Date.now(), ...(problem ? { problem } : {}) }
}

export function failRun(run: ModelRun, message: string): void {
  run.trace.status = 'error'
  run.trace.error = message
}

// Sends the finished trace to the chat panel; it arrives just after the done/error event.
export function finishRun(win: BrowserWindow, requestId: string, run: ModelRun, cancelled: boolean): void {
  run.trace.latencyMs = Date.now() - run.startedAt
  if (cancelled) run.trace.status = 'cancelled'
  if (!win.isDestroyed()) win.webContents.send(`ai:trace:${requestId}`, run.trace)
}
