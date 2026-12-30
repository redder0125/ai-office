import type { AiProvider } from '../../shared/types'
import { AntigravityRuntime } from './antigravity.ts'
import { CursorRuntime } from './cursor.ts'
import type { AgentRuntime, AiBackend, AskOptions, AskResult, RuntimeEvent, SecretaryEvent, SecretaryRun, SecretaryRunOpts } from './types'

export type AcpProvider = 'cursor' | 'antigravity'

const BASE_DISALLOWED_TOOLS = ['Bash', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Read', 'Glob', 'Grep'] as const
const WEB_TOOL_RE = /^(?:web_?search|web_?fetch)$/i

export interface AcpBackendDeps {
  createRuntime?: (provider: AcpProvider, onEvent: (e: RuntimeEvent) => void) => AgentRuntime
  defaultModel?: (provider: AcpProvider) => string | undefined
}

/** Check whether a tool call is permitted for the secretary role (scoped MCP server + optional web search/fetch). */
export function isSecretaryToolAllowed(
  toolName: string,
  input: Record<string, unknown>,
  toolsName: string,
  allowedMcpNames: ReadonlySet<string>,
  webSearch: boolean,
): boolean {
  if (typeof input.command === 'string') return false
  if (
    toolName.startsWith(`mcp__${toolsName}__`) ||
    toolName.startsWith(`${toolsName}/`) ||
    toolName.startsWith(`${toolsName}:`) ||
    toolName.startsWith(`${toolsName}.`)
  ) {
    return true
  }
  if (allowedMcpNames.has(toolName)) return true
  if (webSearch && WEB_TOOL_RE.test(toolName)) return true
  return false
}

function defaultCreateRuntime(provider: AcpProvider, onEvent: (e: RuntimeEvent) => void): AgentRuntime {
  return provider === 'cursor' ? new CursorRuntime(onEvent) : new AntigravityRuntime(onEvent)
}

/** Runs secretary and internal one-shot prompts through an ACP provider runtime. */
export class AcpSecretaryBackend implements AiBackend {
  readonly provider: AiProvider
  private readonly acpProvider: AcpProvider
  private readonly deps: AcpBackendDeps

  constructor(provider: AcpProvider, deps: AcpBackendDeps = {}) {
    this.provider = provider
    this.acpProvider = provider
    this.deps = deps
  }

  private makeRuntime(onEvent: (e: RuntimeEvent) => void): AgentRuntime {
    return (this.deps.createRuntime ?? defaultCreateRuntime)(this.acpProvider, onEvent)
  }

  private modelId(explicit?: string): string | undefined {
    return explicit ?? this.deps.defaultModel?.(this.acpProvider)
  }

  /** Tool-free one-shot prompt for summaries, away answers, and meeting turns. */
  ask(opts: AskOptions): Promise<AskResult> {
    if (opts.abortController?.signal.aborted) return Promise.reject(new Error('abort'))
    return new Promise<AskResult>((resolve, reject) => {
      let settled = false
      let lastText = ''
      let runtime: AgentRuntime | null = null

      const cleanup = () => {
        opts.abortController?.signal.removeEventListener('abort', onAbort)
        runtime?.dispose()
      }
      const finishResolve = (res: AskResult) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(res)
      }
      const finishReject = (err: unknown) => {
        if (settled) return
        settled = true
        cleanup()
        reject(err instanceof Error ? err : new Error(String(err)))
      }
      const onAbort = () => finishReject(new Error('abort'))
      opts.abortController?.signal.addEventListener('abort', onAbort, { once: true })

      runtime = this.makeRuntime((event) => {
        if (settled) return
        if (event.type === 'text') lastText = event.text
        else if (event.type === 'result') {
          if (!event.ok) return finishReject(new Error(event.text || `${this.provider} internal AI failed`))
          finishResolve({
            text: (lastText || event.text || '').trim(),
            costUsd: event.costUsd,
            tokensIn: event.tokensIn,
            tokensOut: event.tokensOut,
          })
        } else if (event.type === 'error') {
          finishReject(event.error)
        }
      })

      runtime.start({
        cwd: opts.cwd,
        modelId: this.modelId(opts.modelId),
        resumeId: null,
        approvalMode: 'ask',
        tuning: { fast: false },
        systemPromptAppend: opts.system,
        mcpServers: {},
        selectedMcp: [],
        skills: undefined,
        disallowedTools: [...BASE_DISALLOWED_TOOLS, 'WebSearch', 'WebFetch'],
        canUseTool: async () => ({ behavior: 'deny', message: 'Tools are disabled for internal prompts.' }),
        onToolUse: () => ({ deny: 'Tools are disabled for internal prompts.' }),
      })
      runtime.send(opts.prompt, [])
    })
  }

  /** Runs a secretary prompt with scoped secretary MCP tools and optional web search/fetch. */
  secretary(o: SecretaryRunOpts): SecretaryRun {
    const events = new (class {
      queue: SecretaryEvent[] = []
      waiters: Array<() => void> = []
      done = false
      push(e: SecretaryEvent) {
        if (this.done) return
        this.queue.push(e)
        this.waiters.splice(0).forEach((wake) => wake())
      }
      finish() {
        this.done = true
        this.waiters.splice(0).forEach((wake) => wake())
      }
      async *[Symbol.asyncIterator](): AsyncGenerator<SecretaryEvent> {
        while (!this.done || this.queue.length) {
          if (!this.queue.length) await new Promise<void>((resolve) => this.waiters.push(resolve))
          while (this.queue.length) yield this.queue.shift()!
        }
      }
    })()

    const allowedMcpNames = new Set(o.allowedToolNames ?? [])
    let toolCalls = 0
    let limit: 'max_turns' | null = null
    let closed = false

    const runtime = this.makeRuntime((event) => {
      if (closed) return
      if (event.type === 'tool') {
        toolCalls++
        events.push({ type: 'tool', name: event.name, input: event.input })
        if (toolCalls > o.maxTurns && !limit) {
          limit = 'max_turns'
          void runtime.interrupt()
        }
      } else if (event.type === 'text') {
        events.push({ type: 'text', text: event.text })
      } else if (event.type === 'result') {
        events.push({
          type: 'result',
          subtype: limit ?? (event.ok ? 'success' : 'error'),
          costUsd: event.costUsd,
          tokensIn: event.tokensIn,
          tokensOut: event.tokensOut,
        })
        events.finish()
        runtime.dispose()
      } else if (event.type === 'error') {
        events.push({
          type: 'result',
          subtype: limit ?? 'error',
          costUsd: 0,
          tokensIn: 0,
          tokensOut: 0,
        })
        events.finish()
        runtime.dispose()
      }
    })

    const asRecord = (input: unknown): Record<string, unknown> =>
      input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {}

    const scopeNote = o.webSearch
      ? `Use only the ${o.toolsName} MCP tools and web search/fetch tools. Do not use shell, file editing, or local file reading tools.`
      : `Use only the ${o.toolsName} MCP tools. Do not use web search, shell, file editing, or local file reading tools.`

    runtime.start({
      cwd: o.cwd,
      modelId: this.modelId(),
      resumeId: null,
      approvalMode: 'ask',
      tuning: { fast: false },
      systemPromptAppend: `${o.system}\n${scopeNote}`,
      mcpServers: { [o.toolsName]: o.tools },
      selectedMcp: [o.toolsName],
      skills: undefined,
      disallowedTools: [...BASE_DISALLOWED_TOOLS, ...(o.webSearch ? [] : ['WebSearch', 'WebFetch'])],
      canUseTool: async (toolName, input) =>
        isSecretaryToolAllowed(toolName, input, o.toolsName, allowedMcpNames, o.webSearch)
          ? { behavior: 'allow' }
          : { behavior: 'deny', message: '비서는 이 도구를 쓸 수 없어요.' },
      onToolUse: (toolName, input) =>
        isSecretaryToolAllowed(toolName, asRecord(input), o.toolsName, allowedMcpNames, o.webSearch)
          ? null
          : { deny: '비서는 이 도구를 쓸 수 없어요.' },
    })
    runtime.send(o.prompt, [])

    return {
      events,
      close: () => {
        closed = true
        runtime.dispose()
        events.finish()
      },
    }
  }
}
