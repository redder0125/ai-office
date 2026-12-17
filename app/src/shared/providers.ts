import type { McpSourceKind } from './types'

/** 공급자 목록은 직원/UI 공용이며 내부 AI 지원 여부는 별도로 제한한다. */
export const PROVIDERS = ['claude', 'codex', 'cursor', 'antigravity', 'lmstudio'] as const

export interface ProviderCaps {
  displayName: string
  supportsInternalAi: boolean
  authKind: 'oauth' | 'config' | 'none'
  modelMode: 'alias' | 'dynamic'
  hasPlanUsage: boolean
  supportsHelpers: boolean
  supportsShellNetwork: boolean
  supportsLightModel: boolean
  supportsEffort: boolean
  supportsFast: boolean
  supportsTerminalResume: boolean
  blockedMcpSources: readonly McpSourceKind[]
  sessionRoot?: 'claude' | 'codex' | 'cursor' | 'antigravity'
}

export const PROVIDER_CAPS = {
  claude: { displayName: 'Claude', supportsInternalAi: true, authKind: 'oauth', modelMode: 'alias', hasPlanUsage: true, supportsHelpers: true, supportsShellNetwork: true, supportsLightModel: true, supportsEffort: true, supportsFast: true, supportsTerminalResume: true, blockedMcpSources: ['codex'] },
  codex: { displayName: 'Codex', supportsInternalAi: true, authKind: 'oauth', modelMode: 'dynamic', hasPlanUsage: true, supportsHelpers: false, supportsShellNetwork: false, supportsLightModel: true, supportsEffort: true, supportsFast: true, supportsTerminalResume: true, blockedMcpSources: ['claudeai'] },
  cursor: { displayName: 'Cursor', supportsInternalAi: false, authKind: 'none', modelMode: 'dynamic', hasPlanUsage: false, supportsHelpers: false, supportsShellNetwork: false, supportsLightModel: false, supportsEffort: false, supportsFast: false, supportsTerminalResume: false, blockedMcpSources: ['claudeai', 'codex'] },
  antigravity: { displayName: 'Antigravity', supportsInternalAi: false, authKind: 'none', modelMode: 'dynamic', hasPlanUsage: false, supportsHelpers: false, supportsShellNetwork: false, supportsLightModel: false, supportsEffort: false, supportsFast: false, supportsTerminalResume: false, blockedMcpSources: ['claudeai', 'codex'] },
  lmstudio: { displayName: 'LM Studio', supportsInternalAi: false, authKind: 'none', modelMode: 'dynamic', hasPlanUsage: false, supportsHelpers: false, supportsShellNetwork: false, supportsLightModel: false, supportsEffort: false, supportsFast: false, supportsTerminalResume: false, blockedMcpSources: ['claudeai', 'codex'] },
} satisfies Record<(typeof PROVIDERS)[number], ProviderCaps>
