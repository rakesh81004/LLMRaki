import { DEFAULT_SETTINGS, type Conversation, type Settings } from './types'

const SETTINGS_KEY = 'settings'
const CONVERSATIONS_KEY = 'conversations'
const MAX_CONVERSATIONS = 100

const SEED_KEY = 'localSeedApplied'

export async function loadSettings(): Promise<Settings> {
  const stored = await chrome.storage.local.get([SETTINGS_KEY, SEED_KEY])
  let settings: Settings = { ...DEFAULT_SETTINGS, ...(stored[SETTINGS_KEY] as Partial<Settings> | undefined) }
  // One-time switch of the main model to Kimi K3.1 Pro on NVIDIA NIM. Applied once, so choosing
  // another provider in Settings afterwards sticks.
  if (settings.mainModelSwitch !== 'kimi-k3.1-pro') {
    settings = { ...settings, provider: 'nvidia', nvidiaModel: 'moonshotai/kimi-k3.1-pro', modelMode: 'manual', mainModelSwitch: 'kimi-k3.1-pro' }
    await chrome.storage.local.set({ [SETTINGS_KEY]: settings })
  }
  // Keys from a local seed file are applied once per key, so a later change in Settings sticks.
  const seed = __LOCAL_SEED__
  const seedId = [seed.minimaxKey, seed.nvidiaKey].filter(Boolean).map((k) => k!.slice(-8)).join('|')
  if (seedId && stored[SEED_KEY] !== seedId) {
    settings = {
      ...settings,
      ...(seed.minimaxKey ? { minimaxKey: seed.minimaxKey } : {}),
      ...(seed.nvidiaKey ? { nvidiaKey: seed.nvidiaKey } : {}),
      ...(seed.provider === 'nvidia' || seed.provider === 'minimax' ? { provider: seed.provider, providerChosen: true } : {})
    }
    await chrome.storage.local.set({ [SETTINGS_KEY]: settings, [SEED_KEY]: seedId })
  }
  return settings
}

export async function saveSettings(settings: Settings): Promise<void> {
  await chrome.storage.local.set({ [SETTINGS_KEY]: settings })
}

export async function loadConversations(): Promise<Conversation[]> {
  const stored = await chrome.storage.local.get(CONVERSATIONS_KEY)
  const list = (stored[CONVERSATIONS_KEY] as Conversation[] | undefined) ?? []
  return list.sort((a, b) => b.updatedAt - a.updatedAt)
}

export async function saveConversation(conversation: Conversation): Promise<Conversation[]> {
  const list = (await loadConversations()).filter((c) => c.id !== conversation.id)
  // Pinned chats are permanent: only ordinary chats make way when there are too many.
  const all = [conversation, ...list]
  const pinned = all.filter((c) => c.pinned)
  const next = [...pinned, ...all.filter((c) => !c.pinned).slice(0, Math.max(0, MAX_CONVERSATIONS - pinned.length))]
  await chrome.storage.local.set({ [CONVERSATIONS_KEY]: next })
  return next
}

export async function deleteConversation(id: string): Promise<Conversation[]> {
  const next = (await loadConversations()).filter((c) => c.id !== id)
  await chrome.storage.local.set({ [CONVERSATIONS_KEY]: next })
  return next
}
