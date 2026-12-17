import type { AiProvider, Attachment } from '../../shared/types'
import type { AgentRuntime, RuntimeEvent, RuntimeStartOpts, RuntimeTuning } from './types'

const BASE_URL = 'http://127.0.0.1:1234/api/v1'

/** Minimal OpenAI-compatible runtime for a model served by LM Studio. */
export class LmStudioRuntime implements AgentRuntime {
  readonly provider: AiProvider = 'lmstudio'
  private opts: RuntimeStartOpts | null = null
  private modelId: string | undefined
  private running = false
  private queue: string[] = []
  private controller: AbortController | null = null
  private sessionId = ''
  private emit: (event: RuntimeEvent) => void

  constructor(emit: (event: RuntimeEvent) => void) { this.emit = emit }
  get isOpen() { return Boolean(this.sessionId) }
  get queued() { return this.queue.length }
  get backlog() { return Math.max(0, this.queue.length - (this.running ? 1 : 0)) }

  start(opts: RuntimeStartOpts) {
    this.opts = opts
    this.modelId = opts.modelId
    this.sessionId = opts.resumeId ?? ''
    if (this.sessionId) this.emit({ type: 'init', sessionId: this.sessionId, terminalOnly: [] })
    void this.drain()
  }

  send(text: string, _attachments: Attachment[]) { this.queue.push(text); void this.drain() }
  private async drain() {
    if (this.running || !this.opts || !this.queue.length) return
    this.running = true
    const text = this.queue.shift()!
    const controller = new AbortController()
    this.controller = controller
    try {
      if (!this.modelId) {
        const catalogResponse = await fetch(`${BASE_URL}/models`, { signal: controller.signal })
        if (!catalogResponse.ok) throw new Error(`LM Studio model list failed (HTTP ${catalogResponse.status})`)
        const catalog = await catalogResponse.json() as { models?: { key?: string; type?: string }[] }
        this.modelId = catalog.models?.find((model) => (!model.type || model.type === 'llm') && model.key)?.key
        if (!this.modelId) throw new Error('No downloaded LLM model was found in LM Studio.')
      }
      const response = await fetch(`${BASE_URL}/chat`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, signal: controller.signal,
        body: JSON.stringify({
          model: this.modelId,
          input: text,
          store: true,
          ...(this.sessionId ? { previous_response_id: this.sessionId } : { system_prompt: this.opts.systemPromptAppend || 'You are a helpful AI Office employee.' }),
        }),
      })
      if (!response.ok) throw new Error(`LM Studio request failed (HTTP ${response.status}). Check that the Local Server is running and the selected model is available.`)
      const data = await response.json() as { output?: { type?: string; content?: string }[]; response_id?: string; stats?: { input_tokens?: number; total_output_tokens?: number } }
      const answer = (data.output ?? []).filter((item) => item.type === 'message').map((item) => item.content ?? '').join('\n').trim()
      if (!answer) throw new Error('LM Studio returned an empty response')
      if (data.response_id) {
        this.sessionId = data.response_id
        this.emit({ type: 'init', sessionId: this.sessionId, terminalOnly: [] })
      }
      this.emit({ type: 'textDelta', text: answer })
      this.emit({ type: 'text', text: answer })
      this.emit({ type: 'result', ok: true, subtype: 'success', text: '', numTurns: 1, costUsd: 0, tokensIn: data.stats?.input_tokens ?? 0, tokensOut: data.stats?.total_output_tokens ?? 0 })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.emit({ type: 'result', ok: false, subtype: 'error', text: message, numTurns: 1, costUsd: 0, tokensIn: 0, tokensOut: 0 })
    } finally {
      this.controller = null
      this.running = false
      void this.drain()
    }
  }
  async interrupt() { this.controller?.abort() }
  setModel(modelId: string | undefined) { this.modelId = modelId }
  setTuning(_tuning: RuntimeTuning) {}
  dropQueued() { this.queue = [] }
  close() { this.controller?.abort(); this.sessionId = ''; this.opts = null }
  closeKeepingQueued() { this.close() }
  dispose() { this.dropQueued(); this.close() }
  async loadCommands() { return [] }
}
