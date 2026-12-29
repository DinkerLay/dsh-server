#!/usr/bin/env node
import { launchDshServer } from './index.js'

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  let host: string | undefined
  let port: number | undefined
  const extraArgs: string[] = []

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--host' && argv[i + 1]) {
      host = argv[++i]
    } else if (arg === '--port' && argv[i + 1]) {
      port = Number(argv[++i])
    } else {
      extraArgs.push(arg)
    }
  }

  const child = await launchDshServer({ host, port, extraArgs })

  const forwardSignal = (sig: NodeJS.Signals): void => {
    if (!child.killed) child.kill(sig)
  }
  process.on('SIGINT', () => forwardSignal('SIGINT'))
  process.on('SIGTERM', () => forwardSignal('SIGTERM'))

  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal)
    } else {
      process.exit(code ?? 0)
    }
  })
}

main().catch((err) => {
  console.error('[dsh-server] Fatal startup error:', err)
  process.exit(1)
})
