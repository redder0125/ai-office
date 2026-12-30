import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AcpRuntime } from './acp.ts'
import type { RuntimeEvent } from './types'

const WINDOWS_CLI = path.join(os.homedir(), 'AppData', 'Local', 'agy', 'bin', 'agy.exe')

export function antigravityCommand(): { file: string; args: string[] } | null {
  if (process.platform === 'win32') return fs.existsSync(WINDOWS_CLI) ? { file: WINDOWS_CLI, args: ['acp'] } : null
  const file = path.join(os.homedir(), '.local', 'bin', 'agy')
  return fs.existsSync(file) ? { file, args: ['acp'] } : null
}

/** AgentRuntime backed by the Antigravity ACP CLI. */
export class AntigravityRuntime extends AcpRuntime {
  constructor(emit: (e: RuntimeEvent) => void) {
    super(
      {
        provider: 'antigravity',
        displayName: 'Antigravity',
        extraArgs: [],
        findCommand: antigravityCommand,
      },
      emit,
    )
  }
}
