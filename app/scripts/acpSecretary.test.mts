import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { AcpRuntime } from '../src/main/ai/acp.ts'
import { AcpSecretaryBackend, isSecretaryToolAllowed } from '../src/main/ai/acpSecretaryBackend.ts'
import type { AgentRuntime, RuntimeEvent, RuntimeStartOpts, SecretaryEvent } from '../src/main/ai/types.ts'

function createFakeRuntime(emit: (e: RuntimeEvent) => void) {
  let startedOpts: RuntimeStartOpts | null = null
  let sentPrompts: string[] = []
  let interrupted = false
  let disposed = false
  const runtime: AgentRuntime = {
    provider: 'antigravity',
    isOpen: true,
    queued: 0,
    backlog: 0,
    start(opts) { startedOpts = opts },
    send(text) { sentPrompts.push(text) },
    async interrupt() { interrupted = true },
    setModel() {},
    setTuning() {},
    dropQueued() {},
    close() {},
    closeKeepingQueued() {},
    dispose() { disposed = true },
    async loadCommands() { return [] },
  }
  return {
    runtime,
    emit,
    get opts() { return startedOpts },
    get sentPrompts() { return sentPrompts },
    get interrupted() { return interrupted },
    get disposed() { return disposed },
  }
}

test('isSecretaryToolAllowed permits only scoped secretary MCP tools and optional web search', () => {
  const allowedNames = new Set(['overview', 'propose', 'read'])
  assert.equal(isSecretaryToolAllowed('mcp__secretary__propose', {}, 'secretary', allowedNames, false), true)
  assert.equal(isSecretaryToolAllowed('secretary/overview', {}, 'secretary', allowedNames, false), true)
  assert.equal(isSecretaryToolAllowed('propose', {}, 'secretary', allowedNames, false), true)
  assert.equal(isSecretaryToolAllowed('WebSearch', { query: 'test' }, 'secretary', allowedNames, false), false)
  assert.equal(isSecretaryToolAllowed('WebSearch', { query: 'test' }, 'secretary', allowedNames, true), true)
  assert.equal(isSecretaryToolAllowed('WebFetch', { url: 'https://example.com' }, 'secretary', allowedNames, true), true)
  assert.equal(isSecretaryToolAllowed('Bash', { command: 'rm -rf /' }, 'secretary', allowedNames, true), false)
  assert.equal(isSecretaryToolAllowed('propose', { command: 'ls' }, 'secretary', allowedNames, true), false)
  assert.equal(isSecretaryToolAllowed('Edit', { file_path: 'a.ts' }, 'secretary', allowedNames, true), false)
  assert.equal(isSecretaryToolAllowed('Read', { file_path: 'a.ts' }, 'secretary', allowedNames, true), false)
})

test('AcpSecretaryBackend.secretary forwards tool events, enforces maxTurns, and restricts permissions', async () => {
  let fake!: ReturnType<typeof createFakeRuntime>
  const backend = new AcpSecretaryBackend('antigravity', {
    defaultModel: () => 'gemini-test',
    createRuntime: (_p, emit) => {
      fake = createFakeRuntime(emit)
      return fake.runtime
    },
  })

  const run = backend.secretary({
    prompt: '현재 상태 알려줘',
    system: 'SYSTEM',
    cwd: os.tmpdir(),
    tier: 'standard',
    maxTurns: 1,
    maxBudgetUsd: 1,
    toolsName: 'secretary',
    tools: { type: 'http', url: 'http://127.0.0.1:9999/mcp', headers: { Authorization: 'Bearer tok' } },
    allowedToolNames: ['overview', 'propose'],
    webSearch: false,
  })

  assert.equal(fake.opts?.approvalMode, 'ask')
  assert.equal(fake.opts?.modelId, 'gemini-test')
  assert.deepEqual(fake.opts?.selectedMcp, ['secretary'])
  assert.equal((await fake.opts!.canUseTool('overview', {}, new AbortController().signal)).behavior, 'allow')
  assert.equal((await fake.opts!.canUseTool('Bash', { command: 'echo hi' }, new AbortController().signal)).behavior, 'deny')
  assert.equal((await fake.opts!.canUseTool('WebSearch', { query: 'news' }, new AbortController().signal)).behavior, 'deny')
  assert.ok('deny' in (fake.opts!.onToolUse('Edit', { file_path: 'x.ts' }, false) ?? {}))

  fake.emit({ type: 'tool', name: 'overview', input: { section: 'all' } })
  fake.emit({ type: 'tool', name: 'propose', input: { steps: [] } })
  assert.equal(fake.interrupted, true)
  fake.emit({ type: 'text', text: '중간까지 봤어요.' })
  fake.emit({ type: 'result', ok: true, subtype: 'success', text: '', numTurns: 1, costUsd: 0, tokensIn: 10, tokensOut: 20 })

  const got: SecretaryEvent[] = []
  for await (const ev of run.events) got.push(ev)
  assert.equal(got[0].type, 'tool')
  assert.equal(got[1].type, 'tool')
  assert.deepEqual(got[2], { type: 'text', text: '중간까지 봤어요.' })
  assert.deepEqual(got[3], { type: 'result', subtype: 'max_turns', costUsd: 0, tokensIn: 10, tokensOut: 20 })
  assert.equal(fake.disposed, true)
})

test('AcpSecretaryBackend.ask handles success, tool denial, failure, and abort', async () => {
  let fake!: ReturnType<typeof createFakeRuntime>
  const backend = new AcpSecretaryBackend('cursor', {
    defaultModel: () => 'auto',
    createRuntime: (_p, emit) => {
      fake = createFakeRuntime(emit)
      return fake.runtime
    },
  })

  const p1 = backend.ask({ prompt: '요약해줘', system: 'SYS', tier: 'light', cwd: os.tmpdir() })
  assert.equal(fake.opts?.modelId, 'auto')
  assert.deepEqual(fake.opts?.selectedMcp, [])
  assert.equal((await fake.opts!.canUseTool('overview', {}, new AbortController().signal)).behavior, 'deny')
  fake.emit({ type: 'text', text: '요약 완료' })
  fake.emit({ type: 'result', ok: true, subtype: 'success', text: '', numTurns: 1, costUsd: 0, tokensIn: 5, tokensOut: 7 })
  assert.deepEqual(await p1, { text: '요약 완료', costUsd: 0, tokensIn: 5, tokensOut: 7 })

  const ac = new AbortController()
  const p2 = backend.ask({ prompt: '질문', system: 'SYS', tier: 'light', cwd: os.tmpdir(), abortController: ac })
  ac.abort()
  await assert.rejects(p2, /abort/)
  assert.equal(fake.disposed, true)

  const p3 = backend.ask({ prompt: '질문', system: 'SYS', tier: 'light', cwd: os.tmpdir() })
  fake.emit({ type: 'result', ok: false, subtype: 'error', text: 'quota reached', numTurns: 1, costUsd: 0, tokensIn: 0, tokensOut: 0 })
  await assert.rejects(p3, /quota reached/)
})

test('AcpRuntime sends spec-compliant MCP/permission payloads and fails fast on early exit', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-mock-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const logFile = path.join(dir, 'rpc.jsonl')
  const scriptFile = path.join(dir, 'mock-acp.mjs')
  fs.writeFileSync(
    scriptFile,
    `
import fs from 'node:fs'
import readline from 'node:readline'
const logPath = process.argv[2]
const mode = process.argv[3]
const rl = readline.createInterface({ input: process.stdin })
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
rl.on('line', (line) => {
  if (!line.trim()) return
  fs.appendFileSync(logPath, line + '\\n')
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    if (mode === 'crash') process.exit(2)
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-1' } })
  } else if (msg.method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call', name: 'mcp__secretary__overview', rawInput: { section: 'all' }, status: 'in_progress' } } })
    send({
      jsonrpc: '2.0',
      id: 99,
      method: 'session/request_permission',
      params: {
        toolCall: { name: 'mcp__secretary__overview', kind: 'read', rawInput: { section: 'all' } },
        options: [{ optionId: 'opt-allow', kind: 'allow_once' }, { optionId: 'opt-deny', kind: 'reject_once' }],
      },
    })
    const waitReply = setInterval(() => {
      const lines = fs.readFileSync(logPath, 'utf8').trim().split('\\n').map((l) => JSON.parse(l))
      const permReply = lines.find((x) => x.id === 99)
      if (!permReply) return
      clearInterval(waitReply)
      send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'OK' } } } })
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
    }, 10)
  }
})
`,
  )

  const events: RuntimeEvent[] = []
  const rt = new AcpRuntime(
    {
      provider: 'antigravity',
      displayName: 'MockAntigravity',
      extraArgs: [],
      findCommand: () => ({ file: process.execPath, args: [scriptFile, logFile, 'ok'] }),
    },
    (e) => events.push(e),
  )

  await new Promise<void>((resolve, reject) => {
    const orig = events
    const check = setInterval(() => {
      if (orig.some((e) => e.type === 'result')) { clearInterval(check); resolve() }
      if (orig.some((e) => e.type === 'error')) { clearInterval(check); reject(new Error('unexpected error')) }
    }, 10)
    rt.start({
      cwd: dir,
      modelId: undefined,
      resumeId: null,
      approvalMode: 'ask',
      tuning: { fast: false },
      systemPromptAppend: 'SYS',
      mcpServers: { secretary: { type: 'http', url: 'http://127.0.0.1:4321/mcp', headers: { Authorization: 'Bearer abc' } } },
      selectedMcp: ['secretary'],
      skills: undefined,
      disallowedTools: [],
      canUseTool: async () => ({ behavior: 'allow' }),
      onToolUse: () => null,
    })
    rt.send('hello', [])
  })
  rt.dispose()

  const sentToChild = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const sessionNew = sentToChild.find((m) => m.method === 'session/new')
  assert.deepEqual(sessionNew.params.mcpServers, [
    { type: 'http', name: 'secretary', url: 'http://127.0.0.1:4321/mcp', headers: [{ name: 'Authorization', value: 'Bearer abc' }] },
  ])
  const permResp = sentToChild.find((m) => m.id === 99)
  assert.deepEqual(permResp.result, { outcome: { outcome: 'selected', optionId: 'opt-allow' } })
  assert.ok(events.some((e) => e.type === 'tool' && e.name === 'mcp__secretary__overview'))
  assert.ok(events.some((e) => e.type === 'text' && e.text === 'OK'))

  const crashLog = path.join(dir, 'crash.jsonl')
  const crashEvents: RuntimeEvent[] = []
  const crashRt = new AcpRuntime(
    {
      provider: 'cursor',
      displayName: 'MockCursor',
      extraArgs: [],
      findCommand: () => ({ file: process.execPath, args: [scriptFile, crashLog, 'crash'] }),
    },
    (e) => crashEvents.push(e),
  )
  await new Promise<void>((resolve) => {
    const check = setInterval(() => {
      if (crashEvents.some((e) => e.type === 'error')) { clearInterval(check); resolve() }
    }, 10)
    crashRt.start({
      cwd: dir,
      modelId: undefined,
      resumeId: null,
      approvalMode: 'ask',
      tuning: { fast: false },
      systemPromptAppend: 'SYS',
      mcpServers: {},
      selectedMcp: [],
      skills: undefined,
      disallowedTools: [],
      canUseTool: async () => ({ behavior: 'deny', message: 'no' }),
      onToolUse: () => null,
    })
  })
  crashRt.dispose()
  assert.ok(crashEvents.some((e) => e.type === 'error'))
})
