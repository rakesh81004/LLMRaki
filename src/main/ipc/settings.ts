import { ipcMain, app, safeStorage } from 'electron'
import { promises as fs } from 'fs'
import path from 'path'
import { isEffortPreference, type EffortPreference } from '../../../shared/modelCatalog'

export interface RecentFolder {
  path: string
  name: string
  lastOpened: number
}

export type Provider = 'openai' | 'ollama' | 'gemini' | 'minimax' | 'qwen' | 'nvidia'

interface StoredSettings {
  apiKeyEncrypted?: string
  model?: string
  recentFolders?: RecentFolder[]
  provider?: Provider
  ollamaModel?: string
  geminiApiKeyEncrypted?: string
  geminiModel?: string
  // Default reasoning-effort preference for chat requests.
  effort?: EffortPreference
  minimaxApiKeyEncrypted?: string
  minimaxModel?: string
  // Qwen runs on the user's own OpenAI-compatible server: its address, an optional key, and the model it serves.
  qwenBaseUrl?: string
  qwenApiKeyEncrypted?: string
  qwenModel?: string
  // NVIDIA NIM's free developer API (build.nvidia.com), serving open-weights models such as Kimi K3.1 Pro.
  nvidiaApiKeyEncrypted?: string
  nvidiaModel?: string
}

export type CompatProviderId = 'minimax' | 'qwen' | 'nvidia'

export interface CompatProviderConfig {
  hasKey: boolean
  model: string
  baseUrl: string
}

const COMPAT_DEFAULTS: Record<CompatProviderId, { model: string; baseUrl: string }> = {
  minimax: { model: 'MiniMax-M3.1-Flash', baseUrl: 'https://api.minimax.io/v1' },
  qwen: { model: 'Qwen/Qwen3.8-27B', baseUrl: 'http://localhost:8000/v1' },
  nvidia: { model: 'moonshotai/kimi-k3.1-pro', baseUrl: 'https://integrate.api.nvidia.com/v1' }
}

function encrypt(value: string): string {
  return safeStorage.isEncryptionAvailable()
    ? safeStorage.encryptString(value).toString('base64')
    : Buffer.from(value, 'utf-8').toString('base64')
}

function decrypt(stored: string | undefined): string | null {
  if (!stored) return null
  const buf = Buffer.from(stored, 'base64')
  return safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(buf) : buf.toString('utf-8')
}

export async function getCompatConfig(provider: CompatProviderId): Promise<CompatProviderConfig> {
  const settings = await readSettings()
  if (provider === 'minimax') {
    return { hasKey: !!settings.minimaxApiKeyEncrypted, model: settings.minimaxModel ?? COMPAT_DEFAULTS.minimax.model, baseUrl: COMPAT_DEFAULTS.minimax.baseUrl }
  }
  if (provider === 'nvidia') {
    return { hasKey: !!settings.nvidiaApiKeyEncrypted, model: settings.nvidiaModel ?? COMPAT_DEFAULTS.nvidia.model, baseUrl: COMPAT_DEFAULTS.nvidia.baseUrl }
  }
  return {
    hasKey: !!settings.qwenApiKeyEncrypted,
    model: settings.qwenModel ?? COMPAT_DEFAULTS.qwen.model,
    baseUrl: (settings.qwenBaseUrl ?? COMPAT_DEFAULTS.qwen.baseUrl).replace(/\/+$/, '')
  }
}

export async function getCompatKey(provider: CompatProviderId): Promise<string | null> {
  const settings = await readSettings()
  return decrypt(
    provider === 'minimax'
      ? settings.minimaxApiKeyEncrypted
      : provider === 'nvidia'
        ? settings.nvidiaApiKeyEncrypted
        : settings.qwenApiKeyEncrypted
  )
}

function isCompatProvider(value: unknown): value is CompatProviderId {
  return value === 'minimax' || value === 'qwen' || value === 'nvidia'
}

const MAX_RECENT_FOLDERS = 10

function settingsPath(): string {
  return path.join(app.getPath('userData'), 'settings.json')
}

async function readSettings(): Promise<StoredSettings> {
  try {
    const raw = await fs.readFile(settingsPath(), 'utf-8')
    return JSON.parse(raw)
  } catch {
    return {}
  }
}

async function writeSettings(settings: StoredSettings): Promise<void> {
  await fs.writeFile(settingsPath(), JSON.stringify(settings, null, 2), 'utf-8')
}

export function registerSettingsHandlers(): void {
  ipcMain.handle('settings:hasApiKey', async () => {
    const settings = await readSettings()
    return Boolean(settings.apiKeyEncrypted)
  })

  ipcMain.handle('settings:setApiKey', async (_e, apiKey: string) => {
    const settings = await readSettings()
    if (safeStorage.isEncryptionAvailable()) {
      settings.apiKeyEncrypted = safeStorage.encryptString(apiKey).toString('base64')
    } else {
      // Rare fallback: OS keychain unavailable, so store base64 instead of real encryption.
      settings.apiKeyEncrypted = Buffer.from(apiKey, 'utf-8').toString('base64')
    }
    await writeSettings(settings)
  })

  ipcMain.handle('settings:clearApiKey', async () => {
    const settings = await readSettings()
    delete settings.apiKeyEncrypted
    await writeSettings(settings)
  })

  // Only called when the user explicitly clicks "reveal" or "copy" in Settings — the decrypted
  // key never crosses into the renderer otherwise.
  ipcMain.handle('settings:revealApiKey', async () => {
    return getDecryptedApiKey()
  })

  ipcMain.handle('settings:getModel', async () => {
    const settings = await readSettings()
    return settings.model ?? 'gpt-4o-mini'
  })

  ipcMain.handle('settings:setModel', async (_e, model: string) => {
    const settings = await readSettings()
    settings.model = model
    await writeSettings(settings)
  })

  ipcMain.handle('settings:getProvider', async () => {
    const settings = await readSettings()
    return settings.provider ?? 'ollama'
  })

  ipcMain.handle('settings:setProvider', async (_e, provider: Provider) => {
    const settings = await readSettings()
    settings.provider = provider
    await writeSettings(settings)
  })

  ipcMain.handle('settings:getOllamaModel', async () => {
    const settings = await readSettings()
    return settings.ollamaModel ?? 'llama3.2'
  })

  ipcMain.handle('settings:setOllamaModel', async (_e, model: string) => {
    const settings = await readSettings()
    settings.ollamaModel = model
    await writeSettings(settings)
  })

  ipcMain.handle('settings:hasGeminiKey', async () => {
    const settings = await readSettings()
    return Boolean(settings.geminiApiKeyEncrypted)
  })

  ipcMain.handle('settings:setGeminiKey', async (_e, apiKey: string) => {
    const settings = await readSettings()
    if (safeStorage.isEncryptionAvailable()) {
      settings.geminiApiKeyEncrypted = safeStorage.encryptString(apiKey).toString('base64')
    } else {
      settings.geminiApiKeyEncrypted = Buffer.from(apiKey, 'utf-8').toString('base64')
    }
    await writeSettings(settings)
  })

  ipcMain.handle('settings:clearGeminiKey', async () => {
    const settings = await readSettings()
    delete settings.geminiApiKeyEncrypted
    await writeSettings(settings)
  })

  ipcMain.handle('settings:revealGeminiKey', async () => {
    return getDecryptedGeminiKey()
  })

  ipcMain.handle('settings:getGeminiModel', async () => {
    const settings = await readSettings()
    return settings.geminiModel ?? 'gemini-3.6-flash'
  })

  ipcMain.handle('settings:setGeminiModel', async (_e, model: string) => {
    const settings = await readSettings()
    settings.geminiModel = model
    await writeSettings(settings)
  })

  ipcMain.handle('settings:getEffort', async () => getEffort())

  ipcMain.handle('settings:getCompatConfig', async (_e, provider: unknown) => {
    if (!isCompatProvider(provider)) throw new Error(`Unknown provider: ${String(provider)}`)
    return getCompatConfig(provider)
  })

  ipcMain.handle(
    'settings:setCompatConfig',
    async (_e, provider: unknown, patch: { key?: string | null; model?: string; baseUrl?: string }) => {
      if (!isCompatProvider(provider)) throw new Error(`Unknown provider: ${String(provider)}`)
      const settings = await readSettings()
      if (provider === 'minimax') {
        if (patch.key === null) delete settings.minimaxApiKeyEncrypted
        else if (patch.key) settings.minimaxApiKeyEncrypted = encrypt(patch.key.trim())
        if (patch.model) settings.minimaxModel = patch.model.trim()
      } else if (provider === 'nvidia') {
        if (patch.key === null) delete settings.nvidiaApiKeyEncrypted
        else if (patch.key) settings.nvidiaApiKeyEncrypted = encrypt(patch.key.trim())
        if (patch.model) settings.nvidiaModel = patch.model.trim()
      } else {
        if (patch.key === null) delete settings.qwenApiKeyEncrypted
        else if (patch.key) settings.qwenApiKeyEncrypted = encrypt(patch.key.trim())
        if (patch.model) settings.qwenModel = patch.model.trim()
        if (patch.baseUrl !== undefined) settings.qwenBaseUrl = patch.baseUrl.trim()
      }
      await writeSettings(settings)
    }
  )

  // Only on an explicit reveal/copy click in Settings, like the other keys.
  ipcMain.handle('settings:revealCompatKey', async (_e, provider: unknown) => {
    if (!isCompatProvider(provider)) throw new Error(`Unknown provider: ${String(provider)}`)
    return getCompatKey(provider)
  })

  ipcMain.handle('settings:setEffort', async (_e, effort: unknown) => {
    if (!isEffortPreference(effort)) throw new Error(`Unknown effort level: ${String(effort)}`)
    const settings = await readSettings()
    settings.effort = effort
    await writeSettings(settings)
  })

  ipcMain.handle('settings:getRecentFolders', async () => {
    return getRecentFolders()
  })

  ipcMain.handle('settings:removeRecentFolder', async (_e, folderPath: string) => {
    return removeRecentFolder(folderPath)
  })

  ipcMain.handle('settings:clearRecentFolders', async () => {
    const settings = await readSettings()
    settings.recentFolders = []
    await writeSettings(settings)
  })
}

export async function getRecentFolders(): Promise<RecentFolder[]> {
  const settings = await readSettings()
  return (settings.recentFolders ?? []).sort((a, b) => b.lastOpened - a.lastOpened)
}

export async function addRecentFolder(folderPath: string): Promise<RecentFolder[]> {
  const settings = await readSettings()
  const existing = (settings.recentFolders ?? []).filter((f) => f.path !== folderPath)
  const name = path.basename(folderPath)
  existing.unshift({ path: folderPath, name, lastOpened: Date.now() })
  settings.recentFolders = existing.slice(0, MAX_RECENT_FOLDERS)
  await writeSettings(settings)
  return settings.recentFolders
}

export async function removeRecentFolder(folderPath: string): Promise<RecentFolder[]> {
  const settings = await readSettings()
  settings.recentFolders = (settings.recentFolders ?? []).filter((f) => f.path !== folderPath)
  await writeSettings(settings)
  return settings.recentFolders
}

export async function getDecryptedApiKey(): Promise<string | null> {
  const settings = await readSettings()
  if (!settings.apiKeyEncrypted) return null
  const buf = Buffer.from(settings.apiKeyEncrypted, 'base64')
  if (safeStorage.isEncryptionAvailable()) {
    return safeStorage.decryptString(buf)
  }
  return buf.toString('utf-8')
}

export async function getModel(): Promise<string> {
  const settings = await readSettings()
  return settings.model ?? 'gpt-4o-mini'
}

export async function getDecryptedGeminiKey(): Promise<string | null> {
  const settings = await readSettings()
  if (!settings.geminiApiKeyEncrypted) return null
  const buf = Buffer.from(settings.geminiApiKeyEncrypted, 'base64')
  if (safeStorage.isEncryptionAvailable()) {
    return safeStorage.decryptString(buf)
  }
  return buf.toString('utf-8')
}

export async function getGeminiModel(): Promise<string> {
  const settings = await readSettings()
  return settings.geminiModel ?? 'gemini-3.6-flash'
}

export async function getProvider(): Promise<Provider> {
  const settings = await readSettings()
  return settings.provider ?? 'ollama'
}

export async function getOllamaModel(): Promise<string> {
  const settings = await readSettings()
  return settings.ollamaModel ?? 'llama3.2'
}

export async function getEffort(): Promise<EffortPreference> {
  const settings = await readSettings()
  return isEffortPreference(settings.effort) ? settings.effort : 'medium'
}

// A one-time hand-off of keys: if <userData>/import-keys.json exists at startup, its keys are
// encrypted into settings like any key typed into Settings, and the file is deleted straight away.
// Fields: minimaxKey, nvidiaKey, provider ("nvidia" | "minimax" | "qwen" | "gemini" | "openai" | "ollama").
export async function importPendingKeys(): Promise<void> {
  const file = path.join(app.getPath('userData'), 'import-keys.json')
  let raw: string
  try {
    raw = await fs.readFile(file, 'utf-8')
  } catch {
    return
  }
  try {
    const data = JSON.parse(raw) as { minimaxKey?: string; nvidiaKey?: string; provider?: string }
    const settings = await readSettings()
    if (typeof data.minimaxKey === 'string' && data.minimaxKey.trim()) {
      settings.minimaxApiKeyEncrypted = encrypt(data.minimaxKey.trim())
      settings.minimaxModel ??= COMPAT_DEFAULTS.minimax.model
    }
    if (typeof data.nvidiaKey === 'string' && data.nvidiaKey.trim()) {
      settings.nvidiaApiKeyEncrypted = encrypt(data.nvidiaKey.trim())
      settings.nvidiaModel ??= COMPAT_DEFAULTS.nvidia.model
    }
    if (data.provider && ['openai', 'ollama', 'gemini', 'minimax', 'qwen', 'nvidia'].includes(data.provider)) {
      settings.provider = data.provider as Provider
    }
    await writeSettings(settings)
  } finally {
    await fs.rm(file, { force: true })
  }
}
