/**
 * Lightweight length-prefixed binary framing protocol over raw HTTP/1.1 Upgrade socket
 * for full-duplex Worker <-> Sandbox Runner process streaming (supports both one-shot
 * bash commands and long-lived `dsh-tool-bash-persistent` sessions).
 *
 * Frame layout: [1 byte type][4 byte uint32BE length][payload bytes]
 */

export const FrameType = {
  STDIN: 0x01,
  STDOUT: 0x02,
  STDERR: 0x03,
  STDIN_EOF: 0x04,
  SIGNAL: 0x05,
  EXIT: 0x06,
  ERROR: 0x07,
  PING: 0x08,
} as const

export type FrameTypeCode = (typeof FrameType)[keyof typeof FrameType]

export interface SandboxStreamSpec {
  userId: string
  username?: string
  sessionId?: string
  profile?: 'light' | 'heavy' | 'unified'
  execClass?: 'fast' | 'batch' | 'background'
  mode: 'read-only' | 'workspace-write'
  workspaceRoot: string
  cwd: string
  allowNetwork?: boolean
  argv: string[]
}

export function encodeFrame(type: FrameTypeCode, payload?: Buffer | string): Buffer {
  const body =
    payload === undefined
      ? Buffer.alloc(0)
      : Buffer.isBuffer(payload)
        ? payload
        : Buffer.from(payload, 'utf8')
  const buf = Buffer.allocUnsafe(5 + body.length)
  buf.writeUInt8(type, 0)
  buf.writeUInt32BE(body.length, 1)
  if (body.length > 0) body.copy(buf, 5)
  return buf
}

export class FrameDecoder {
  private buf: Buffer = Buffer.alloc(0)

  push(chunk: Buffer, onFrame: (type: FrameTypeCode, payload: Buffer) => void): void {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk])
    while (this.buf.length >= 5) {
      const type = this.buf.readUInt8(0) as FrameTypeCode
      const len = this.buf.readUInt32BE(1)
      if (len > 32 * 1024 * 1024) {
        throw new Error(`Sandbox stream frame too large: ${len}`)
      }
      if (this.buf.length < 5 + len) break
      const payload = this.buf.subarray(5, 5 + len)
      this.buf = this.buf.subarray(5 + len)
      onFrame(type, payload)
    }
  }
}
