import { PROVIDERS, PROVIDER_CAPS } from '../../shared/providers.ts'
import type { ProvidersStatus } from '../../shared/types'

/** Only providers that can power the app's internal AI satisfy onboarding. */
export function loginGate(status: Partial<Record<keyof ProvidersStatus, { state: string }>> | null) {
  const providers = PROVIDERS.filter((provider) => PROVIDER_CAPS[provider].supportsInternalAi)
  const isChecking = status === null || providers.some((provider) => !status[provider])
  const ready = providers.filter((provider) => status?.[provider]?.state === 'ready')
  const isOk = ready.length > 0
  return { isChecking, isOk, isBlocked: !isChecking && !isOk, isAllReady: providers.length > 0 && ready.length === providers.length }
}
