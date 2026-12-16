import { spawn, type ChildProcessByStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AiProvider, Attachment } from '../../shared/types'
import type { AgentRuntime, RuntimeEvent, RuntimeStartOpts, RuntimeTuning, ToolDecision } from './types'
import { isAcpQuotaFailure } from './acp'

const WINDOWS_CLI = path.join(os.homedir(), 'AppData', 'Local', 'cursor-agent', 'agent.ps1')
export function cursorAgentCommand(): { file: string; args: string[] } | null {
  if (process.platform === 'win32') return fs.existsSync(WINDOWS_CLI) ? { file: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', WINDOWS_CLI] } : null
  const file = path.join(os.homedir(), '.local', 'bin', 'agent')
  return fs.existsSync(file) ? { file, args: [] } : null
}

type Json = Record<string, any>
export class CursorRuntime implements AgentRuntime {
  readonly provider: AiProvider = 'cursor'
  private child: ChildProcessByStdio<Writable, Readable, null> | null = null
  private opts: RuntimeStartOpts | null = null
  private sessionId: string | null = null
  private seq = 0
  private buf = ''
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  private promptId: number | null = null
  private running = false
  private active = false
  private queuedText: string[] = []
  private turnAbort: AbortController | null = null
  private tuning: RuntimeTuning = { fast: false }
  private turnText = ''
  get isOpen() { return Boolean(this.child && this.sessionId) }
  get queued() { return this.queuedText.length }
  get backlog() { return Math.max(0, this.queuedText.length - (this.running ? 1 : 0)) }

  private emit: (e: RuntimeEvent) => void
  constructor(emit: (e: RuntimeEvent) => void) { this.emit = emit }
  start(opts: RuntimeStartOpts) {
    this.opts = opts; this.tuning = opts.tuning
    void this.open(opts).catch((e) => this.fail(e))
  }
  private async open(opts: RuntimeStartOpts) {
    const command = cursorAgentCommand()
    if (!command) throw new Error('Cursor Agent CLI를 찾을 수 없습니다')
    this.child = spawn(command.file, [...command.args, '--trust', 'acp'], { cwd: opts.cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', (chunk: string) => this.read(chunk))
    this.child.on('error', (e) => this.fail(e))
    this.child.on('exit', (code) => { if (this.active) this.fail(new Error(`Cursor Agent가 종료됐습니다 (${code ?? 'signal'})`)) })
    const initialized = await this.rpc('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'ai-office', version: '1.10.1' } })
    this.notify('initialized', {})
    const mcpServers = Object.entries(opts.mcpServers).filter(([name]) => opts.selectedMcp.includes(name)).map(([name, config]) => 'command' in config
      ? { name, command: config.command, args: config.args ?? [], env: config.env ?? {} }
      : { name, transport: { type: config.type, url: config.url, headers: config.headers ?? {} } })
    const session = await this.rpc('session/new', { cwd: opts.cwd, mcpServers })
    this.sessionId = session.sessionId
    this.active = true
    this.emit({ type: 'init', sessionId: this.sessionId!, terminalOnly: [] })
    if (initialized?.agentCapabilities?.sessionCapabilities?.resume) { /* resume is negotiated by ACP */ }
    void this.drain()
  }
  private read(chunk: string) {
    this.buf += chunk
    let nl: number
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl).trim(); this.buf = this.buf.slice(nl + 1)
      if (!line) continue
      let m: Json
      try { m = JSON.parse(line) } catch { continue }
      if (typeof m.id === 'number' && this.pending.has(m.id)) {
        const p = this.pending.get(m.id)!; this.pending.delete(m.id); m.error ? p.reject(new Error(m.error.message ?? 'Cursor ACP error')) : p.resolve(m.result); continue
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
    if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
      const tool = u.name ?? u.title ?? 'Cursor tool'
      this.emit({ type: 'backgroundTasks', tasks: u.status === 'in_progress' || u.status === 'pending' ? [tool] : [] })
    }
  }
  private async permission(m: Json) {
    const p = m.params ?? {}, subject = p.subject ?? {}, call = subject.toolCall ?? {}
    const name = subject.type === 'command' ? 'Bash' : call.kind === 'edit' ? 'Edit' : call.name ?? 'Cursor tool'
    const input = subject.type === 'command' ? { command: subject.command, cwd: subject.cwd } : call.input ?? { title: p.title, description: p.description }
    const options = Array.isArray(p.options) ? p.options : []
    let decision: ToolDecision = { behavior: 'deny', message: 'Unsupported Cursor permission request' }
    try {
      const guarded = this.opts?.onToolUse(name, input, false)
      if (!guarded || !('deny' in guarded)) decision = await this.opts!.canUseTool(name, input, this.turnAbort?.signal ?? new AbortController().signal)
    } catch { /* fail closed */ }
    const kind = options.find((o: Json) => o.kind === (decision.behavior === 'allow' ? 'allow_once' : 'reject_once'))
    this.respond(m.id, { outcome: kind ? { outcome: 'selected', optionId: kind.optionId } : { outcome: 'cancelled' } })
  }
  private rpc(method: string, params: Json): Promise<any> {
    const id = ++this.seq
    return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject }); this.writeMessage({ jsonrpc: '2.0', id, method, params }) })
  }
  private writeMessage(m: Json) { this.child?.stdin.write(`${JSON.stringify(m)}\n`) }
  private notify(method: string, params: Json) { this.writeMessage({ jsonrpc: '2.0', method, params }) }
  private respond(id: number, result: Json) { this.writeMessage({ jsonrpc: '2.0', id, result: { outcome: result } }) }
  send(text: string, _attachments: Attachment[]) { this.queuedText.push(text); void this.drain() }
  private async drain() {
    if (this.running || !this.sessionId || !this.queuedText.length) return
    this.running = true
    const text = this.queuedText.shift()!
    this.turnText = ''
    this.turnAbort = new AbortController()
    try {
      const prompt = this.opts?.systemPromptAppend ? `${this.opts.systemPromptAppend}\n\n${text}` : text
      await this.rpc('session/prompt', { sessionId: this.sessionId, prompt: [{ type: 'text', text: prompt }] })
      const answer = this.turnText.trim()
      const quotaFailure = isAcpQuotaFailure(answer)
      if (!quotaFailure && answer) this.emit({ type: 'text', text: answer })
      this.emit({ type: 'result', ok: !quotaFailure, subtype: quotaFailure ? 'error' : 'success', text: quotaFailure ? answer : '', numTurns: 1, costUsd: 0, tokensIn: 0, tokensOut: 0 })
    } catch (e) { this.emit({ type: 'result', ok: false, subtype: 'error', text: e instanceof Error ? e.message : String(e), numTurns: 1, costUsd: 0, tokensIn: 0, tokensOut: 0 }) }
    finally { this.turnAbort = null; this.running = false; void this.drain() }
  }
  async interrupt() { this.turnAbort?.abort(); if (this.sessionId) this.notify('session/cancel', { sessionId: this.sessionId }) }
  setModel(_modelId: string | undefined) {}
  setTuning(tuning: RuntimeTuning) { this.tuning = tuning }
  dropQueued() { this.queuedText = [] }
  close() { if (this.sessionId) this.notify('session/close', { sessionId: this.sessionId }); this.child?.kill(); this.child = null; this.sessionId = null; this.active = false }
  closeKeepingQueued() { this.close() }
  dispose() { this.dropQueued(); this.close() }
  async loadCommands() { return [] }
  private fail(e: unknown) { this.emit({ type: 'error', error: e }); this.close() }
}
