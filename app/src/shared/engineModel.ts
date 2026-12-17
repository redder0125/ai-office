import type { AiProvider, EquipmentCatalog, McpSourceKind, ModelChoice, ProvidersStatus } from './types'
import { PROVIDER_CAPS, PROVIDERS } from './providers.ts'

/** 엔진을 정하지 않았을 때 쓸 공급자: 첫 준비된 엔진, 상태를 모르면 Claude */
export const defaultProvider = (s: ProvidersStatus | null | undefined): AiProvider => PROVIDERS.find((p) => s?.[p].state === 'ready') ?? 'claude'

const CLAUDE_MODELS = new Set(['default', 'fable', 'opus', 'sonnet', 'haiku'])
const looksGpt = (m: string, codexModels: string[]) => codexModels.includes(m) || /^(gpt|o\d|codex)/i.test(m)

/** 엔진과 모델을 맞춘다: Claude는 Claude 별칭을 쓰고 동적 엔진은 제공된 모델 ID를 쓴다. */
export function fitEngineModel(provider: AiProvider | undefined, model: ModelChoice, codexModels: string[] = []): { provider: AiProvider; model: ModelChoice } {
  const p = provider ?? 'claude'
  if (p === 'claude') {
    if (CLAUDE_MODELS.has(model)) return { provider: p, model }
    return looksGpt(model, codexModels) ? { provider: 'codex', model } : { provider: p, model: 'default' }
  }
  return { provider: p, model: CLAUDE_MODELS.has(model) ? 'default' : model }
}

/** 화면·기록에 쓰는 엔진 이름 (번역하지 않는 고유 이름) */
export const ENGINE_NAME: Record<AiProvider, string> = { claude: 'Claude', codex: 'GPT', cursor: 'Cursor', antigravity: 'Antigravity', lmstudio: 'LM Studio' }

/** 지급된 연결 도구 중 그 엔진에서 못 쓰는 것: Codex 설정의 도구는 GPT만, claude.ai 커넥터는 GPT에서 못 붙인다 (카탈로그에 없는 이름은 판단하지 않는다) */
export function engineUnsupportedMcp(catalog: EquipmentCatalog, equipped: string[], provider: AiProvider): string[] {
  const kind = new Map(catalog.mcpServers.map((m) => [m.name, m.sourceKind]))
  const blocked = PROVIDER_CAPS[provider].blockedMcpSources
  return equipped.filter((name) => blocked.some((source) => source === kind.get(name)))
}

/** 이미 저장된 직원의 모델이 엔진에 안 맞는지 */
export const isEngineMismatch = (provider: AiProvider, model: ModelChoice) => provider === 'claude' ? !CLAUDE_MODELS.has(model) : model !== 'default' && CLAUDE_MODELS.has(model)

/** 준비된 엔진과 모델 입력 규칙을 비서에게 안내한다. */
export function engineGuide(status: ProvidersStatus | null | undefined): string {
  if (!status) return ''
  const ready = PROVIDERS.filter((p) => status[p].state === 'ready')
  if (!ready.length) return ''
  const models = (provider: AiProvider) => status[provider].models.length ? status[provider].models.map((m) => `"${m}"`).join(' · ') : '없음'
  return `

엔진(고용)
- 직원 엔진은 Claude(provider "claude"), GPT(provider "codex"), Cursor(provider "cursor"), Antigravity(provider "antigravity"), LM Studio(provider "lmstudio")입니다. 직원 목록에 직원마다 엔진이 나옵니다.
- hire의 provider는 대표가 특정 엔진을 말했을 때 그 값을 쓰고, 말하지 않았으면 생략합니다(앱이 연결된 엔진으로 정합니다).
- provider "claude"면 model은 "default"|"fable"|"opus"|"sonnet"|"haiku" 중에서 고릅니다. provider "codex"의 모델: ${models('codex')}. provider "cursor"의 모델: ${models('cursor')}. provider "antigravity"의 모델: ${models('antigravity')}. provider "lmstudio"의 모델: ${models('lmstudio')}. 모델을 말하지 않았으면 "default"로 둡니다.
- updateStaff의 model도 그 직원의 엔진에 맞는 모델이어야 합니다.`
}

