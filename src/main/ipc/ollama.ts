import { ipcMain, BrowserWindow } from 'electron'
import {
  effortRejectionMessage,
  isEffortRejection,
  ollamaRecord,
  recordCall,
  recordUsage,
  withEffort,
  type ModelRecord
} from '../../../shared/modelCatalog'
import { failRun, finishRun, startRun, type ChatOptions } from './modelRun'
import type { ChatMessage } from './openai'

const OLLAMA_BASE_URL = 'http://localhost:11434'
const activeRequests = new Map<string, AbortController>()

// Ollama reports each model's thinking control in /api/show; that's what decides the `think` value.
async function modelRecord(model: string): Promise<ModelRecord> {
  try {
    const response = await fetch(`${OLLAMA_BASE_URL}/api/show`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model }),
      signal: AbortSignal.timeout(3000)
    })
    return ollamaRecord(model, response.ok ? await response.json() : {})
  } catch {
    return ollamaRecord(model, {})
  }
}

// Ollama's chat API takes raw base64 (no "data:" prefix) in a per-message `images` array.
function toOllamaMessages(
  messages: ChatMessage[]
): { role: string; content: string; images?: string[] }[] {
  return messages.map((m) => ({
    role: m.role,
    content: m.content,
    ...(m.images && m.images.length > 0 ? { images: m.images.map((img) => img.data) } : {})
  }))
}

async function streamOllamaChat(
  win: BrowserWindow,
  requestId: string,
  model: string,
  messages: ChatMessage[],
  options?: ChatOptions
): Promise<void> {
  const channel = (suffix: string) => `ai:${suffix}:${requestId}`
  const controller = new AbortController()
  activeRequests.set(requestId, controller)
  const run = await startRun('ollama', model, messages, options, false)
  const fail = (message: string): void => {
    failRun(run, message)
    win.webContents.send(channel('error'), message)
  }

  try {
    const { body, applied } = withEffort(
      { model, messages: toOllamaMessages(messages), stream: true },
      await modelRecord(model),
      run.level
    )
    const response = await fetch(`${OLLAMA_BASE_URL}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal
    })

    if (!response.ok || !response.body) {
      const text = await response.text().catch(() => '')
      fail(
        isEffortRejection(response.status, text, applied)
          ? effortRejectionMessage('ollama', model, applied, text)
          : `Ollama error (${response.status}): ${text || 'Is Ollama running? Try "ollama serve".'}`
      )
      return
    }
    recordCall(run.trace, 'ollama', model, applied)

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''

      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          const parsed = JSON.parse(trimmed)
          const delta = parsed.message?.content
          if (delta) {
            win.webContents.send(channel('chunk'), delta)
          }
          if (parsed.done) {
            recordUsage(run.trace, parsed.prompt_eval_count, parsed.eval_count)
            win.webContents.send(channel('done'))
            return
          }
        } catch {}
      }
    }
    win.webContents.send(channel('done'))
  } catch (err) {
    if (controller.signal.aborted) {
      win.webContents.send(channel('done'))
    } else {
      const message = err instanceof Error ? err.message : String(err)
      const hint = message.includes('fetch failed')
        ? `Could not reach Ollama at ${OLLAMA_BASE_URL}. Is it running? Try "ollama serve" in a terminal.`
        : message
      fail(hint)
    }
  } finally {
    activeRequests.delete(requestId)
    finishRun(win, requestId, run, controller.signal.aborted)
  }
}

export function registerOllamaHandlers(): void {
  ipcMain.handle(
    'ollama:sendMessage',
    async (event, requestId: string, model: string, messages: ChatMessage[], options?: ChatOptions) => {
      const win = BrowserWindow.fromWebContents(event.sender)
      if (!win) return
      void streamOllamaChat(win, requestId, model, messages, options)
    }
  )

  ipcMain.handle('ollama:cancel', async (_e, requestId: string) => {
    activeRequests.get(requestId)?.abort()
  })

  ipcMain.handle('ollama:listModels', async (): Promise<string[]> => {
    try {
      const response = await fetch(`${OLLAMA_BASE_URL}/api/tags`)
      if (!response.ok) return []
      const data = await response.json()
      return (data.models ?? []).map((m: { name: string }) => m.name)
    } catch {
      return []
    }
  })
}
