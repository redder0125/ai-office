import type { AiProvider, InternalAi, ProvidersStatus } from '../../shared/types'
import { PROVIDERS } from '../../shared/providers.ts'
import { CodexRuntime } from './codex'
import { CodexBackend } from './codexBackend'
import { ClaudeBackend, ClaudeRuntime, claudeModelId } from './claude'
import { CursorRuntime } from './cursor'
import { AntigravityRuntime } from './antigravity'
import { AcpSecretaryBackend } from './acpSecretaryBackend'
import { LocalAiRuntime } from './localAi'
import { FallbackBackend } from './fallback'
import { internalProviders, shouldFallback } from './aiSelect'
import type { AgentRuntime, AiBackend, AskOptions, AskResult, RuntimeEvent } from './types'

export type * from './types'

/** 직원의 공급자에 맞는 세션을 만든다  */
export interface ProviderAdapter {
  createRuntime(onEvent: (e: RuntimeEvent) => void): AgentRuntime
  /** 비서·요약 등 앱 내부 AI를 지원하는 공급자만 제공한다. */
  backend?: AiBackend
  modelId(model: Parameters<typeof claudeModelId>[0]): string | undefined
}

/** 직원 런타임과 내부 AI 구현을 공급자별 어댑터로 묶는다. */
export const PROVIDER_ADAPTERS: Record<AiProvider, ProviderAdapter> = {
  claude: { createRuntime: (onEvent) => new ClaudeRuntime(onEvent), backend: new ClaudeBackend(), modelId: (model) => claudeModelId(model) },
  codex: { createRuntime: (onEvent) => new CodexRuntime(onEvent), backend: new CodexBackend(), modelId: (model) => model === 'default' ? undefined : model },
  cursor: {
    createRuntime: (onEvent) => new CursorRuntime(onEvent),
    backend: new AcpSecretaryBackend('cursor', { defaultModel: (p) => config.status()?.[p]?.defaultModel || undefined }),
    modelId: (model) => model === 'default' ? undefined : model,
  },
  antigravity: {
    createRuntime: (onEvent) => new AntigravityRuntime(onEvent),
    backend: new AcpSecretaryBackend('antigravity', { defaultModel: (p) => config.status()?.[p]?.defaultModel || undefined }),
    modelId: (model) => model === 'default' ? undefined : model,
  },
  local: { createRuntime: (onEvent) => new LocalAiRuntime(onEvent), modelId: (model) => model === 'default' ? undefined : model },
}

export function createRuntime(provider: AiProvider, onEvent: (e: RuntimeEvent) => void): AgentRuntime {
  const adapter = PROVIDER_ADAPTERS[provider]
  if (!adapter) throw new Error(`지원하지 않는 공급자: ${provider}`)
  return adapter.createRuntime(onEvent)
}

/** 공급자 모델 id (undefined = 공급자 기본) */
export function modelIdFor(provider: AiProvider, model: Parameters<typeof claudeModelId>[0]) {
  return PROVIDER_ADAPTERS[provider].modelId(model)
}

// 앱 내부 AI의 공급자 선택: 설정(internalAi)과 마지막 감지 결과를 main이 넘겨 준다. 넘기지 않으면 Claude 하나 (기존 동작)
let config: { setting: () => InternalAi; status: () => ProvidersStatus | null } = { setting: () => 'claude', status: () => null }
export function configureAi(c: typeof config) {
  config = c
}

const backends = Object.fromEntries(PROVIDERS.flatMap((provider) => {
  const providerBackend = PROVIDER_ADAPTERS[provider].backend
  return providerBackend ? [[provider, providerBackend]] : []
})) as Partial<Record<AiProvider, AiBackend>>

const internalOrder = () => internalProviders(config.setting(), config.status()).filter((p) => backends[p])
const backend = new FallbackBackend(internalOrder, (p) => {
  const providerBackend = backends[p]
  if (!providerBackend) throw new Error(`내부 AI를 지원하지 않는 공급자: ${p}`)
  return providerBackend
})
export function aiBackend(): AiBackend {
  return backend
}

/** 도구 없이 한 번만 답을 받는 호출 */
export const askOnce = (opts: AskOptions) => aiBackend().ask(opts)

/** Read Claude-specific usage without following the internal provider selection. */
export const askClaude = (opts: AskOptions) => PROVIDER_ADAPTERS.claude.backend!.ask(opts)

/** 직원 한 명의 공급자 엔진으로 답을 받는다. 그 공급자가 연결 안 돼 있거나 실패하면 앱 기본 AI로 대신 답하고 usedFallback으로 알린다 */
export async function askAsProvider(provider: AiProvider, model: Parameters<typeof claudeModelId>[0], opts: AskOptions): Promise<AskResult & { provider: AiProvider; usedFallback: boolean }> {
  const status = config.status()
  const ready = provider === 'claude' ? !status || status.claude.state !== 'missing' && status.claude.state !== 'broken' && status.claude.state !== 'loggedOut' : status?.[provider]?.state === 'ready'
  if (ready) {
    try {
      const own = provider === 'claude' ? { ...opts, model } : { ...opts, model: undefined, modelId: modelIdFor(provider, model) }
      const providerBackend = backends[provider]
      if (!providerBackend) throw new Error(`내부 AI를 지원하지 않는 공급자: ${provider}`)
      const r = await providerBackend.ask(own)
      return { ...r, provider, usedFallback: false }
    } catch (e) {
      if (!shouldFallback(e, opts.abortController?.signal.aborted ?? false)) throw e
    }
  }
  const r = await aiBackend().ask({ ...opts, model: undefined })
  return { ...r, provider: aiBackend().provider, usedFallback: true }
}
