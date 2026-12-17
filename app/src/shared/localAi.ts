import type { Settings } from './types.ts'

export type LocalAiKind = Settings['localAi']['kind']
export type LocalAiConnection = Settings['localAi']

export const LOCAL_AI_PRESET_URL: Record<Exclude<LocalAiKind, 'custom'>, string> = {
  lmstudio: 'http://127.0.0.1:1234/v1',
  ollama: 'http://127.0.0.1:11434/v1',
}

/** Normalize a user-provided OpenAI-compatible API base URL. */
export function localAiBaseUrl(connection: LocalAiConnection): string {
  let value = connection.baseUrl.trim().replace(/\/+$/, '')
  if (!value) return ''
  if (!/^https?:\/\//i.test(value)) value = `http://${value}`
  return /\/v1$/i.test(value) ? value : `${value}/v1`
}

export function localAiRootUrl(connection: LocalAiConnection): string {
  return localAiBaseUrl(connection).replace(/\/v1$/i, '')
}

export function localAiProfileKey(connection: LocalAiConnection): string {
  return `${connection.kind}:${localAiBaseUrl(connection).toLowerCase()}`
}
