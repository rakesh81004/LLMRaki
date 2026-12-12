import type { EffortPreference, FixedEffort, ModelExecutionTrace } from '../../shared/modelCatalog'

export type Provider = 'openai' | 'gemini' | 'groq' | 'mistral' | 'ollama' | 'minimax' | 'qwen' | 'nvidia'

// Model and effort choice for a chat. 'auto' mode lets LLMRaki pick the model for each message.
export interface AiPrefs {
  mode: 'manual' | 'auto'
  provider?: Provider
  model?: string
  effort: EffortPreference
}

// Ask: chat only. Edit: fills fields directly, asks before every click. Auto: fills and clicks
// on its own, asking only before clicks that submit, send, pay or delete.
export type Mode = 'ask' | 'edit' | 'auto'

export interface Settings {
  mode: Mode
  provider: Provider
  // Set once the user picks a provider themselves (Settings or first-time setup).
  providerChosen?: boolean
  openaiKey: string
  openaiModel: string
  geminiKey: string
  geminiModel: string
  // Chat models the key can use, best first — fallbacks when the chosen model hits its rate limit.
  geminiModels?: string[]
  groqKey: string
  groqModel: string
  mistralKey: string
  mistralModel: string
  ollamaModel: string
  minimaxKey: string
  minimaxModel: string
  // Qwen runs on the user's own OpenAI-compatible server (vLLM, SGLang…): its address, an optional key, and the model ID it serves.
  qwenBaseUrl: string
  qwenKey: string
  qwenModel: string
  // NVIDIA NIM's free developer API: open-weights models such as Kimi K3.1 Pro.
  nvidiaKey: string
  nvidiaModel: string
  // Which one-time switch of the main model has been applied (so a later choice in Settings sticks).
  mainModelSwitch?: string
  // Defaults for new chats: pick the model per message ('auto') or use the chosen one, and the effort level.
  modelMode: 'manual' | 'auto'
  effort: EffortPreference
  // Set only on the copy of the settings used for one request: the effort level resolved for it.
  runEffort?: FixedEffort
  // When the main provider is at its limit, carry on with the other free providers that have a key.
  fallback: boolean
  // Alerts when LLMRaki needs an Allow/Deny, finishes, or stops on an error.
  sound: boolean
  notifications: boolean
  // About the user, for applications and forms: free-text details plus the text of their résumé.
  profileText: string
  resume?: { name: string; size: number; text: string }
  // Sites where Auto mode may submit, apply or send without asking (e.g. "naukri.com"). Off by default.
  autoApproveSites: string[]
  // Put the tabs LLMRaki works on into a coloured "LLMRaki" tab group.
  groupTabs: boolean
  // When a task stops at the step limit, carry on with it automatically after a short countdown.
  autoContinue: boolean
  // The user's own skills (task playbooks), next to the built-in ones.
  customSkills: { name: string; description: string; instructions: string }[]
  // The user's own automations (instructions + media files), next to the built-in ones.
  customAutomations: {
    name: string
    title: string
    trigger: string
    mode: Mode
    description: string
    instructions: string
    media: Attachment[]
    // Sites where this automation's runs may submit or send without a prompt for each click.
    autoApprove?: string[]
  }[]
}

// Gemini by default: it needs only a free key, while Ollama has to be installed and running locally.
// Groq and Mistral have free tiers too, so they serve as automatic backups once their keys are added.
export const DEFAULT_SETTINGS: Settings = {
  mode: 'ask',
  provider: 'nvidia',
  openaiKey: '',
  openaiModel: 'gpt-4o-mini',
  geminiKey: '',
  geminiModel: 'gemini-3.6-flash',
  groqKey: '',
  groqModel: 'openai/gpt-oss-120b',
  mistralKey: '',
  mistralModel: 'mistral-small-latest',
  ollamaModel: 'llama3.2',
  minimaxKey: '',
  minimaxModel: 'MiniMax-M3.1-Flash',
  qwenBaseUrl: 'http://localhost:8000/v1',
  qwenKey: '',
  qwenModel: 'Qwen/Qwen3.8-27B',
  nvidiaKey: '',
  nvidiaModel: 'moonshotai/kimi-k3.1-pro',
  modelMode: 'manual',
  effort: 'medium',
  fallback: true,
  sound: true,
  notifications: true,
  profileText: '',
  autoApproveSites: [],
  groupTabs: true,
  autoContinue: true,
  customSkills: [],
  customAutomations: []
}

export interface PageContext {
  title: string
  url: string
  // 'selection' when the user had text highlighted, otherwise the page's visible text.
  kind: 'selection' | 'page'
  text: string
  truncated: boolean
}

export interface AgentStep {
  id: string
  // 'message': something the user sent while the task was running, read by LLMRaki mid-task.
  // 'question': LLMRaki asking the user to pick one of `choices` (ask_user).
  kind: 'read' | 'fill' | 'click' | 'navigate' | 'message' | 'skill' | 'memory' | 'question'
  label: string
  detail?: string
  status: 'running' | 'awaiting' | 'done' | 'denied' | 'failed' | 'undone'
  error?: string
  // Enough to put a filled field back the way it was.
  undo?: { tabId: number; ref: string; value: string }
  // Buttons for a step that waits on the user; Allow / Deny when not set.
  choices?: string[]
}

// A file attached to a message: documents are kept as their extracted text, images as base64 JPEG.
export interface Attachment {
  name: string
  size: number
  mimeType: string
  kind: 'text' | 'image'
  text?: string
  truncated?: boolean
  data?: string
  // The original file (base64) for PDFs and Word files, so it can be uploaded to a form. Kept only
  // in pinned chats and for the run itself — not saved with ordinary chats.
  file?: string
}

export interface ChatMessage {
  role: 'user' | 'assistant'
  content: string
  attachments?: Attachment[]
  // Snapshotted when the message is sent, so switching modes later doesn't recolour past messages.
  mode?: Mode
  page?: PageContext
  steps?: AgentStep[]
  error?: boolean
  // Shown under the reply, e.g. which model answered after a rate limit.
  note?: string
  // Which model and effort setting were asked for, and which actually answered.
  trace?: ModelExecutionTrace
}

export interface Conversation {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  messages: ChatMessage[]
  // The automation this chat was started with: follow-up replies keep running under it.
  automation?: string
  // Set once the user has answered the automation's question, which turns on its auto-approved sites.
  automationApproved?: boolean
  // A permanent chat: kept at the top, never pushed out of history, and everything the user shares
  // in it (messages, files, answers) is sent along with every request in it.
  pinned?: boolean
  // This chat's own model and effort choice; new chats start from the defaults in Settings.
  ai?: AiPrefs
}
