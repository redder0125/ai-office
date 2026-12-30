import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AcpRuntime } from './acp.ts'
import type { RuntimeEvent } from './types'

const WINDOWS_CLI = path.join(os.homedir(), 'AppData', 'Local', 'cursor-agent', 'agent.ps1')

export function cursorAgentCommand(): { file: string; args: string[] } | null {
  if (process.platform === 'win32') return fs.existsSync(WINDOWS_CLI) ? { file: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', WINDOWS_CLI] } : null
  const file = path.join(os.homedir(), '.local', 'bin', 'agent')
  return fs.existsSync(file) ? { file, args: [] } : null
}

/** AgentRuntime backed by the Cursor Agent ACP CLI. */
export class CursorRuntime extends AcpRuntime {
  constructor(emit: (e: RuntimeEvent) => void) {
    super(
      {
        provider: 'cursor',
        displayName: 'Cursor Agent',
        extraArgs: ['--trust', 'acp'],
        findCommand: cursorAgentCommand,
      },
      emit,
    )
  }
}
