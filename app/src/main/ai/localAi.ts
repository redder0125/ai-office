import { createHash, randomUUID } from 'node:crypto'
import type { AiProvider, Attachment } from '../../shared/types'
import { localAiBaseUrl, localAiProfileKey, localAiRootUrl, type LocalAiConnection } from '../../shared/localAi.ts'
import type { LocalAiMessage } from '../db.ts'
import type { AgentRuntime, RuntimeEvent, RuntimeStartOpts, RuntimeTuning } from './types'

type OpenAiResponse = { choices?: { message?: { content?: string | null } }[]; usage?: { prompt_tokens?: number; completion_tokens?: number } }

export type LocalAiRuntimeDependencies = {
  getConnection: () => LocalAiConnection | Promise<LocalAiConnection>
  loadMessages: (sessionId: string) => LocalAiMessage[] | Promise<LocalAiMessage[]>
  saveMessages: (sessionId: string, messages: LocalAiMessage[]) => void | Promise<void>
}

const defaultDependencies: LocalAiRuntimeDependencies = {
  getConnection: async () => (await import('../db.ts')).loadSettings().localAi,
  loadMessages: async (sessionId) => (await import('../db.ts')).loadLocalAiMessages(sessionId),
  saveMessages: async (sessionId, messages) => (await import('../db.ts')).saveLocalAiMessages(sessionId, messages),
}

/** Runtime for LM Studio, Ollama, and user-provided OpenAI-compatible local servers. */
export class LocalAiRuntime implements AgentRuntime {
  readonly provider: AiProvider = 'local'
  private opts: RuntimeStartOpts | null = null
  private connection: LocalAiConnection = { kind: 'lmstudio', baseUrl: 'http://127.0.0.1:1234/v1' }
  private modelId: string | undefined
  private running = false
  private queue: string[] = []
  private controller: AbortController | null = null
  private sessionId = ''
  private lmResponseId = ''
  private history: LocalAiMessage[] = []
  private initialized = false
  private emit: (event: RuntimeEvent) => void
  private dependencies: LocalAiRuntimeDependencies

  constructor(emit: (event: RuntimeEvent) => void, dependencies: LocalAiRuntimeDependencies = defaultDependencies) {
    this.emit = emit
    this.dependencies = dependencies
  }
  get isOpen() { return Boolean(this.sessionId) }
  get queued() { return this.queue.length }
  get backlog() { return Math.max(0, this.queue.length - (this.running ? 1 : 0)) }

  start(opts: RuntimeStartOpts) {
    this.opts = opts
    void this.initialize(opts)
  }

  private async initialize(opts: RuntimeStartOpts) {
    try {
      this.connection = await this.dependencies.getConnection()
      if (this.opts !== opts) return
      this.modelId = opts.modelId
      const profileKey = createHash('sha256').update(localAiProfileKey(this.connection)).digest('hex').slice(0, 12)
      if (this.connection.kind === 'lmstudio') {
        const saved = opts.resumeId ?? ''
        const prefix = `local:lmstudio:${profileKey}:`
        if (saved.startsWith(prefix)) {
          this.sessionId = saved
          this.lmResponseId = saved.slice(prefix.length)
        } else if (saved.startsWith('resp_')) {
          this.sessionId = saved
          this.lmResponseId = saved
        } else {
          this.sessionId = ''
          this.lmResponseId = ''
        }
      } else {
        const prefix = `local:chat:${profileKey}:`
        this.sessionId = opts.resumeId?.startsWith(prefix) ? opts.resumeId : `${prefix}${randomUUID()}`
        this.history = await this.dependencies.loadMessages(this.sessionId)
        if (this.opts !== opts) return
      }
      this.initialized = true
      if (this.sessionId) this.emit({ type: 'init', sessionId: this.sessionId, terminalOnly: [] })
      void this.drain()
    } catch (error) {
      if (this.opts !== opts) return
      const message = error instanceof Error ? error.message : String(error)
      this.emit({ type: 'result', ok: false, subtype: 'error', text: message, numTurns: 1, costUsd: 0, tokensIn: 0, tokensOut: 0 })
    }
  }

  send(text: string, _attachments: Attachment[]) { this.queue.push(text); void this.drain() }

  private async resolveModel(signal: AbortSignal): Promise<string> {
    if (this.modelId) return this.modelId
    const baseUrl = localAiBaseUrl(this.connection)
    const url = this.connection.kind === 'lmstudio' ? `${localAiRootUrl(this.connection)}/api/v1/models` : `${baseUrl}/models`
    const response = await fetch(url, { signal })
    if (!response.ok) throw new Error(`Local AI model list failed (HTTP ${response.status})`)
    const body = await response.json() as { models?: { key?: string; type?: string }[]; data?: { id?: string }[] }
    this.modelId = this.connection.kind === 'lmstudio'
      ? body.models?.find((model) => (!model.type || model.type === 'llm') && model.key)?.key
      : body.data?.find((model) => model.id)?.id
    if (!this.modelId) throw new Error('No local AI models were found. Download or add a model in your local AI server first.')
    return this.modelId
  }

  private async drain() {
    if (this.running || !this.initialized || !this.opts || !this.queue.length) return
    this.running = true
    const text = this.queue.shift()!
    const controller = new AbortController()
    this.controller = controller
    try {
      const model = await this.resolveModel(controller.signal)
      const answer = this.connection.kind === 'lmstudio'
        ? await this.askLmStudio(model, text, controller.signal)
        : await this.askOpenAiCompatible(model, text, controller.signal)
      if (!answer.text) throw new Error('Local AI returned an empty response')
      if (answer.sessionId && answer.sessionId !== this.sessionId) {
        this.sessionId = answer.sessionId
        this.emit({ type: 'init', sessionId: this.sessionId, terminalOnly: [] })
      }
      this.emit({ type: 'textDelta', text: answer.text })
      this.emit({ type: 'text', text: answer.text })
      this.emit({ type: 'result', ok: true, subtype: 'success', text: '', numTurns: 1, costUsd: 0, tokensIn: answer.tokensIn, tokensOut: answer.tokensOut })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.emit({ type: 'result', ok: false, subtype: 'error', text: message, numTurns: 1, costUsd: 0, tokensIn: 0, tokensOut: 0 })
    } finally {
      this.controller = null
      this.running = false
      void this.drain()
    }
  }

  private async askLmStudio(model: string, text: string, signal: AbortSignal) {
    const root = localAiRootUrl(this.connection)
    const response = await fetch(`${root}/api/v1/chat`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal,
      body: JSON.stringify({
        model, input: text, store: true,
        ...(this.lmResponseId ? { previous_response_id: this.lmResponseId } : { system_prompt: this.opts?.systemPromptAppend || 'You are a helpful AI employee.' }),
      }),
    })
    if (!response.ok) throw new Error(`LM Studio request failed (HTTP ${response.status}). Check its Local Server and selected model.`)
    const data = await response.json() as { output?: { type?: string; content?: string }[]; response_id?: string; stats?: { input_tokens?: number; total_output_tokens?: number } }
    const answer = (data.output ?? []).filter((item) => item.type === 'message').map((item) => item.content ?? '').join('\n').trim()
    if (data.response_id) {
      this.lmResponseId = data.response_id
      const key = createHash('sha256').update(localAiProfileKey(this.connection)).digest('hex').slice(0, 12)
      return { text: answer, sessionId: `local:lmstudio:${key}:${data.response_id}`, tokensIn: data.stats?.input_tokens ?? 0, tokensOut: data.stats?.total_output_tokens ?? 0 }
    }
    return { text: answer, sessionId: '', tokensIn: data.stats?.input_tokens ?? 0, tokensOut: data.stats?.total_output_tokens ?? 0 }
  }

  private async askOpenAiCompatible(model: string, text: string, signal: AbortSignal) {
    const baseUrl = localAiBaseUrl(this.connection)
    const messages = [
      { role: 'system', content: this.opts?.systemPromptAppend || 'You are a helpful AI employee.' },
      ...this.history,
      { role: 'user', content: text },
    ]
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal,
      body: JSON.stringify({ model, messages, stream: false }),
    })
    if (!response.ok) throw new Error(`Local AI request failed (HTTP ${response.status}). Check the server URL, model, and OpenAI-compatible API.`)
    const data = await response.json() as OpenAiResponse
    const answer = data.choices?.[0]?.message?.content?.trim() ?? ''
    if (answer) {
      this.history.push({ role: 'user', content: text }, { role: 'assistant', content: answer })
      await this.dependencies.saveMessages(this.sessionId, this.history)
    }
    return { text: answer, sessionId: '', tokensIn: data.usage?.prompt_tokens ?? 0, tokensOut: data.usage?.completion_tokens ?? 0 }
  }

  async interrupt() { this.controller?.abort() }
  setModel(modelId: string | undefined) { this.modelId = modelId }
  setTuning(_tuning: RuntimeTuning) {}
  dropQueued() { this.queue = [] }
  close() { this.controller?.abort(); this.sessionId = ''; this.lmResponseId = ''; this.history = []; this.opts = null; this.initialized = false }
  closeKeepingQueued() { this.close() }
  dispose() { this.dropQueued(); this.close() }
  async loadCommands() { return [] }
}
