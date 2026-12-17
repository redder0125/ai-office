import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LocalAiRuntime } from '../src/main/ai/localAi.ts'
import type { LocalAiConnection } from '../src/shared/localAi.ts'
import type { RuntimeEvent, RuntimeStartOpts } from '../src/main/ai/types.ts'

const startOpts = (resumeId: string | null): RuntimeStartOpts => ({
  cwd: process.cwd(), modelId: 'local-model', resumeId, approvalMode: 'ask', tuning: { fast: false },
  systemPromptAppend: 'You are a local test employee.', mcpServers: {}, selectedMcp: [], skills: undefined,
  disallowedTools: [], canUseTool: async () => ({ behavior: 'deny', message: 'unused' }), onToolUse: () => null,
})

const response = (data: unknown) => ({ ok: true, status: 200, json: async () => data }) as Response

test('LM Studio: native API chat stores a response id and resumes it on the next runtime', async () => {
  const originalFetch = globalThis.fetch
  const requests: { url: string; body: Record<string, unknown> }[] = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(input), body: JSON.parse(String(init?.body)) as Record<string, unknown> })
    const index = requests.length
    return response({
      output: [{ type: 'message', content: index === 1 ? 'First reply' : 'Resumed reply' }],
      response_id: index === 1 ? 'resp_saved_1' : 'resp_saved_2',
      stats: { input_tokens: 4, total_output_tokens: 3 },
    })
  }) as typeof fetch

  const connection: LocalAiConnection = { kind: 'lmstudio', baseUrl: 'http://127.0.0.1:1234/v1' }
  const sendAndWait = (events: RuntimeEvent[], resumeId: string | null, text: string) => new Promise<void>((resolve) => {
    const active = new LocalAiRuntime((event) => { events.push(event); if (event.type === 'result') resolve() }, {
      getConnection: () => connection, loadMessages: () => [], saveMessages: () => {},
    })
    // HiredStaff sends first and opens the runtime immediately afterward.
    active.send(text, [])
    active.start(startOpts(resumeId))
  })

  try {
    const firstEvents: RuntimeEvent[] = []
    await sendAndWait(firstEvents, null, 'first')
    assert.equal(requests[0].url, 'http://127.0.0.1:1234/api/v1/chat')
    assert.equal(requests[0].body.store, true)
    assert.equal(requests[0].body.system_prompt, 'You are a local test employee.')
    const savedSession = firstEvents.find((event) => event.type === 'init' && event.sessionId.includes('resp_saved_1'))
    assert.ok(savedSession && savedSession.type === 'init')

    const secondEvents: RuntimeEvent[] = []
    await sendAndWait(secondEvents, savedSession.sessionId, 'continue')
    assert.equal(requests[1].body.previous_response_id, 'resp_saved_1')
    assert.equal('system_prompt' in requests[1].body, false)
    assert.ok(secondEvents.some((event) => event.type === 'init' && event.sessionId.includes('resp_saved_2')))
    assert.equal(secondEvents.some((event) => event.type === 'text' && event.text === 'Resumed reply'), true)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('Ollama: OpenAI-compatible chat persists history under a server-specific session', async () => {
  const originalFetch = globalThis.fetch
  const requests: { url: string; body: Record<string, unknown> }[] = []
  let saved: { role: string; content: string }[] = []
  const connection: LocalAiConnection = { kind: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1' }
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(input), body: JSON.parse(String(init?.body)) as Record<string, unknown> })
    return response({ choices: [{ message: { content: `reply-${requests.length}` } }], usage: { prompt_tokens: 5, completion_tokens: 2 } })
  }) as typeof fetch

  const sendAndWait = (resumeId: string | null, prompt: string) => new Promise<{ events: RuntimeEvent[]; sessionId: string }>((resolve) => {
    const events: RuntimeEvent[] = []
    const active = new LocalAiRuntime((event) => {
      events.push(event)
      if (event.type === 'result') resolve({ events, sessionId: events.find((e) => e.type === 'init')?.sessionId ?? '' })
    }, { getConnection: () => connection, loadMessages: () => saved, saveMessages: (_id, messages) => { saved = messages } })
    active.setModel('llama3.2')
    active.start(startOpts(resumeId))
    active.send(prompt, [])
  })
  try {
    const first = await sendAndWait(null, 'first')
    assert.equal(requests[0].url, 'http://127.0.0.1:11434/v1/chat/completions')
    assert.ok(first.sessionId.startsWith('local:chat:'))
    assert.equal(saved.length, 2)
    const second = await sendAndWait(first.sessionId, 'continue')
    assert.equal((requests[1].body.messages as { role: string }[]).length, 4)
    assert.equal(second.sessionId, first.sessionId)
  } finally {
    globalThis.fetch = originalFetch
  }
})
