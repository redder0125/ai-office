import { spawn, type ChildProcessByStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import type { AiProvider, Attachment } from '../../shared/types'
import type { AgentRuntime, RuntimeEvent, RuntimeStartOpts, RuntimeTuning, ToolDecision } from './types'

type Json = Record<string, any>

export interface AcpProviderConfig {
  provider: AiProvider
  displayName: string
  extraArgs: string[]
  findCommand: () => { file: string; args: string[] } | null
}

/** Identify provider quota failures returned as ordinary ACP assistant text. */
export function isAcpQuotaFailure(text: string): boolean {
  return /(?:individual\s+)?quota\s+(?:has\s+been\s+)?(?:reached|exhausted)|rate\s+limit\s+(?:reached|exceeded)|usage\s+limit\s+(?:reached|exceeded)|할당량.{0,12}(?:초과|소진)|사용량.{0,12}(?:초과|한도)/i.test(text)
}

function toNameValuePairs(record?: Record<string, string>) {
  return Object.entries(record ?? {}).map(([name, value]) => ({ name, value }))
}

/** Shared JSON-RPC ACP runtime for CLI providers such as Cursor Agent and Antigravity. */
export class AcpRuntime implements AgentRuntime {
  readonly provider: AiProvider
  private readonly config: AcpProviderConfig
  private child: ChildProcessByStdio<Writable, Readable, null> | null = null
  private opts: RuntimeStartOpts | null = null
  private sessionId: string | null = null
  private seq = 0
  private buf = ''
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  private running = false
  private closedManually = false
  private queuedText: string[] = []
  private turnAbort: AbortController | null = null
  private tuning: RuntimeTuning = { fast: false }
  private turnText = ''
  private emit: (e: RuntimeEvent) => void

  constructor(config: AcpProviderConfig, emit: (e: RuntimeEvent) => void) {
    this.config = config
    this.provider = config.provider
    this.emit = emit
  }

  get isOpen() { return Boolean(this.child && this.sessionId) }
  get queued() { return this.queuedText.length }
  get backlog() { return Math.max(0, this.queuedText.length - (this.running ? 1 : 0)) }

  start(opts: RuntimeStartOpts) {
    this.opts = opts
    this.tuning = opts.tuning
    this.closedManually = false
    void this.open(opts).catch((e) => {
      if (!this.closedManually) this.fail(e)
    })
  }

  private async open(opts: RuntimeStartOpts) {
    const command = this.config.findCommand()
    if (!command) throw new Error(`${this.config.displayName} CLI를 찾을 수 없습니다`)
    const child = spawn(command.file, [...command.args, ...this.config.extraArgs], {
      cwd: opts.cwd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    this.child = child
    child.stdin.on('error', () => {})
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => this.read(chunk))
    child.on('error', (e) => { if (this.child === child) this.fail(e) })
    child.on('exit', (code) => {
      if (this.child === child) this.fail(new Error(`${this.config.displayName}가 종료됐습니다 (${code ?? 'signal'})`))
    })

    const initialized = await this.rpc('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'ai-office', version: '1.10.1' },
    })
    if (this.closedManually || this.child !== child) return
    this.notify('initialized', {})

    const mcpServers = Object.entries(opts.mcpServers)
      .filter(([name]) => opts.selectedMcp.includes(name))
      .map(([name, config]) =>
        'command' in config
          ? { name, command: config.command, args: config.args ?? [], env: toNameValuePairs(config.env) }
          : { type: config.type, name, url: config.url, headers: toNameValuePairs(config.headers) },
      )
    const session = await this.rpc('session/new', { cwd: opts.cwd, mcpServers })
    if (this.closedManually || this.child !== child) return
    this.sessionId = session.sessionId
    if (opts.modelId && this.supportsModel(session, opts.modelId)) {
      await this.rpc('session/set_model', { sessionId: this.sessionId, modelId: opts.modelId }).catch(() => {})
      if (this.closedManually || this.child !== child) return
    }
    this.emit({ type: 'init', sessionId: this.sessionId!, terminalOnly: [] })
    if (initialized?.agentCapabilities?.sessionCapabilities?.resume) { /* resume is negotiated by ACP */ }
    void this.drain()
  }

  private supportsModel(session: Json, modelId: string): boolean {
    const models = session?.models?.availableModels
    if (!Array.isArray(models)) return true
    return models.some((m: unknown) => (typeof m === 'string' ? m : (m as Json)?.modelId ?? (m as Json)?.id) === modelId)
  }

  private read(chunk: string) {
    this.buf += chunk
    let nl: number
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl).trim()
      this.buf = this.buf.slice(nl + 1)
      if (!line) continue
      let m: Json
      try { m = JSON.parse(line) } catch { continue }
      if (typeof m.id === 'number' && this.pending.has(m.id)) {
        const p = this.pending.get(m.id)!
        this.pending.delete(m.id)
        if (m.error) p.reject(new Error(m.error.message ?? `${this.config.displayName} ACP error`))
        else p.resolve(m.result)
        continue
      }
      if (m.method === 'session/request_permission') void this.permission(m)
      if (m.method === 'session/update') this.update(m.params?.update ?? {})
    }
  }

  private update(u: Json) {
    if (u.sessionUpdate === 'agent_message_chunk') {
      const text = u.content?.text ?? ''
      this.turnText += text
      this.emit({ type: 'textDelta', text })
    }
    if (u.sessionUpdate === 'tool_call') {
      const name = String(u.name ?? u.title ?? `${this.config.displayName} tool`)
      const raw = u.rawInput ?? u.input
      const input = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>
      this.emit({ type: 'tool', name, input })
      this.emit({ type: 'backgroundTasks', tasks: u.status === 'in_progress' || u.status === 'pending' ? [name] : [] })
    } else if (u.sessionUpdate === 'tool_call_update') {
      const name = String(u.name ?? u.title ?? `${this.config.displayName} tool`)
      this.emit({ type: 'backgroundTasks', tasks: u.status === 'in_progress' || u.status === 'pending' ? [name] : [] })
    }
  }

  private async permission(m: Json) {
    const p = m.params ?? {}, subject = p.subject ?? {}, call = p.toolCall ?? subject.toolCall ?? {}
    const name = subject.type === 'command'
      ? 'Bash'
      : call.kind === 'edit'
        ? 'Edit'
        : String(call.name ?? call.title ?? p.title ?? `${this.config.displayName} tool`)
    const input = (subject.type === 'command'
      ? { command: subject.command, cwd: subject.cwd }
      : call.input ?? call.rawInput ?? { title: call.title ?? p.title, kind: call.kind, description: p.description }) as Record<string, unknown>
    const options = Array.isArray(p.options) ? p.options : []
    let decision: ToolDecision = { behavior: 'deny', message: `Unsupported ${this.config.displayName} permission request` }
    try {
      const guarded = this.opts?.onToolUse(name, input, false)
      if (guarded && 'deny' in guarded) decision = { behavior: 'deny', message: guarded.deny }
      else decision = await this.opts!.canUseTool(name, input, this.turnAbort?.signal ?? new AbortController().signal)
    } catch { /* fail closed */ }
    const preferred = decision.behavior === 'allow' ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always']
    const chosen = preferred.map((kind) => options.find((o: Json) => o.kind === kind)).find(Boolean)
    this.respond(m.id, chosen ? { outcome: 'selected', optionId: chosen.optionId } : { outcome: 'cancelled' })
  }

  private rpc(method: string, params: Json): Promise<any> {
    const id = ++this.seq
    return new Promise((resolve, reject) => {
      if (!this.child) return reject(new Error(`${this.config.displayName} session is not open`))
      this.pending.set(id, { resolve, reject })
      this.writeMessage({ jsonrpc: '2.0', id, method, params })
    })
  }

  private writeMessage(m: Json) {
    if (!this.child?.stdin.writable) return
    try { this.child.stdin.write(`${JSON.stringify(m)}\n`) } catch { /* child exited */ }
  }

  private notify(method: string, params: Json) {
    this.writeMessage({ jsonrpc: '2.0', method, params })
  }

  private respond(id: number, outcome: Json) {
    this.writeMessage({ jsonrpc: '2.0', id, result: { outcome } })
  }

  send(text: string, _attachments: Attachment[]) {
    this.queuedText.push(text)
    void this.drain()
  }

  private async drain() {
    if (this.running || !this.sessionId || !this.queuedText.length) return
    this.running = true
    const text = this.queuedText.shift()!
    this.turnText = ''
    this.turnAbort = new AbortController()
    try {
      const prompt = this.opts?.systemPromptAppend ? `${this.opts.systemPromptAppend}\n\n${text}` : text
      await this.rpc('session/prompt', { sessionId: this.sessionId, prompt: [{ type: 'text', text: prompt }] })
      if (this.closedManually) return
      const answer = this.turnText.trim()
      const quotaFailure = isAcpQuotaFailure(answer)
      if (!quotaFailure && answer) this.emit({ type: 'text', text: answer })
      this.emit({
        type: 'result',
        ok: !quotaFailure,
        subtype: quotaFailure ? 'error' : 'success',
        text: quotaFailure ? answer : '',
        numTurns: 1,
        costUsd: 0,
        tokensIn: 0,
        tokensOut: 0,
      })
    } catch (e) {
      if (this.closedManually) return
      this.emit({
        type: 'result',
        ok: false,
        subtype: 'error',
        text: e instanceof Error ? e.message : String(e),
        numTurns: 1,
        costUsd: 0,
        tokensIn: 0,
        tokensOut: 0,
      })
    } finally {
      this.turnAbort = null
      this.running = false
      if (!this.closedManually) void this.drain()
    }
  }

  async interrupt() {
    this.turnAbort?.abort()
    if (this.sessionId) this.notify('session/cancel', { sessionId: this.sessionId })
  }

  setModel(modelId: string | undefined) {
    if (this.sessionId && modelId) {
      void this.rpc('session/set_model', { sessionId: this.sessionId, modelId }).catch(() => {})
    }
  }

  setTuning(tuning: RuntimeTuning) { this.tuning = tuning }
  dropQueued() { this.queuedText = [] }

  close() {
    this.closedManually = true
    const child = this.child
    const sid = this.sessionId
    this.child = null
    this.sessionId = null
    if (sid && child) {
      try {
        if (child.stdin.writable) child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/close', params: { sessionId: sid } })}\n`)
      } catch { /* ignore */ }
    }
    for (const p of this.pending.values()) p.reject(new Error('abort'))
    this.pending.clear()
    child?.kill()
  }

  closeKeepingQueued() { this.close() }
  dispose() { this.dropQueued(); this.close() }
  async loadCommands() { return [] }

  private fail(e: unknown) {
    this.emit({ type: 'error', error: e })
    this.close()
  }
}
