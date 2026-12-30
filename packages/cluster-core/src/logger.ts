export function formatErr(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code
    return code ? `${String(code)}: ${err.message}` : err.message
  }
  return String(err)
}

export function logWarn(component: string, message: string, err?: unknown): void {
  if (process.env.DSH_LOG_SILENT === '1') return
  const suffix = err !== undefined ? ` (${formatErr(err)})` : ''
  console.warn(`[dsh-server:${component}] WARN ${message}${suffix}`)
}

export function logError(component: string, message: string, err?: unknown): void {
  if (process.env.DSH_LOG_SILENT === '1') return
  const suffix = err !== undefined ? ` (${formatErr(err)})` : ''
  console.error(`[dsh-server:${component}] ERROR ${message}${suffix}`)
}
