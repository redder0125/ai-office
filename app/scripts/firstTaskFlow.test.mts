import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loginGate } from '../src/renderer/lib/firstTaskFlow.ts'
import { PROVIDERS, PROVIDER_CAPS } from '../src/shared/providers.ts'

const eligible = PROVIDERS.filter((provider) => PROVIDER_CAPS[provider].supportsInternalAi)
const status = (ready?: string) => Object.fromEntries(
  PROVIDERS.map((provider) => [provider, { state: provider === ready ? 'ready' : 'missing' }]),
)

for (const provider of eligible) {
  test(`A ready ${provider} account passes onboarding`, () => {
    assert.deepEqual(loginGate(status(provider)), {
      isChecking: false, isOk: true, isBlocked: false, isAllReady: eligible.length === 1,
    })
  })
}

test('No ready accounts blocks onboarding after checking', () => {
  assert.deepEqual(loginGate(status()), {
    isChecking: false, isOk: false, isBlocked: true, isAllReady: false,
  })
})

test('All supported accounts ready is distinguished from a single ready account', () => {
  const all = Object.fromEntries(PROVIDERS.map((provider) => [provider, { state: 'ready' }]))
  assert.equal(loginGate(all).isAllReady, true)
})

test('Incomplete results remain in the checking state', () => {
  assert.deepEqual(loginGate(null), { isChecking: true, isOk: false, isBlocked: false, isAllReady: false })
  assert.equal(loginGate({}).isChecking, true)
  assert.equal(loginGate({}).isBlocked, false)
})

test('Providers without internal AI support do not pass onboarding', () => {
  for (const provider of PROVIDERS.filter((p) => !PROVIDER_CAPS[p].supportsInternalAi)) {
    assert.equal(loginGate(status(provider)).isOk, false)
  }
})
