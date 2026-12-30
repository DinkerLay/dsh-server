import crypto from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import {
  AttachmentError,
  AttachmentId,
  AttachmentStore,
  ImageVariantId,
  type FileAttachmentRef,
  type ImageAttachmentLimits,
  type ImageAttachmentRef,
  type ImageMediaType,
  type ImageRequestTarget,
  type RequestImageAttachment,
  type SaveFileAttachment,
  type SaveFileStreamAttachment,
  type SaveImageAttachment,
  type StoredImageAttachment,
} from '@deepseek-ai/dsh-attachment'
import type { PgAttachmentRepository } from '@dsh-server/storage-pg'

const ACCEPTED_IMAGE_TYPES: readonly ImageMediaType[] = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]

function detectImageMeta(buf: Uint8Array, declared: ImageMediaType): { width: number; height: number; mediaType: ImageMediaType } {
  const b = Buffer.from(buf)
  // PNG header: 89 50 4E 47 0D 0A 1A 0A, IHDR width@16, height@20
  if (b.length >= 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    return { width: b.readUInt32BE(16), height: b.readUInt32BE(20), mediaType: 'image/png' }
  }
  // GIF header: GIF87a / GIF89a, width@6 LE, height@8 LE
  if (b.length >= 10 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) {
    return { width: b.readUInt16LE(6), height: b.readUInt16LE(8), mediaType: 'image/gif' }
  }
  // JPEG SOF marker scan
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let off = 2
    while (off + 9 < b.length) {
      if (b[off] !== 0xff) {
        off++
        continue
      }
      const marker = b[off + 1]!
      if (marker === 0xc0 || marker === 0xc2) {
        return { width: b.readUInt16BE(off + 7), height: b.readUInt16BE(off + 5), mediaType: 'image/jpeg' }
      }
      const segLen = b.readUInt16BE(off + 2)
      if (segLen < 2) break
      off += 2 + segLen
    }
    return { width: 1024, height: 1024, mediaType: 'image/jpeg' }
  }
  // WEBP
  if (b.length >= 30 && b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { width: 1024, height: 1024, mediaType: 'image/webp' }
  }
  return { width: 1024, height: 1024, mediaType: declared }
}

/**
 * Tenant-bound `ctx.attachments` Seam backed by PostgreSQL `attachments` (with pluggable S3 driver).
 * Replaces `attachment-local` so images and files survive Worker failover and never produce 404s.
 */
export class TenantPgAttachmentStore extends AttachmentStore {
  readonly imageLimits: ImageAttachmentLimits = {
    maxImageBytes: 20 * 1024 * 1024,
    maxImagesPerMessage: 12,
    maxMessageImageBytes: 40 * 1024 * 1024,
    maxImagePixels: 36_000_000,
    maxImageDimension: 8192,
    mediaTypes: ACCEPTED_IMAGE_TYPES,
  }

  constructor(
    ctx: Context,
    private readonly repo: PgAttachmentRepository,
    private readonly tenantId: string,
  ) {
    super(ctx)
  }

  async validateImage(input: SaveImageAttachment): Promise<void> {
    if (!input.data || input.data.byteLength === 0) {
      throw new AttachmentError('Empty image payload.', 'INVALID_IMAGE')
    }
    if (input.data.byteLength > this.imageLimits.maxImageBytes) {
      throw new AttachmentError('Image exceeds size limit.', 'IMAGE_TOO_LARGE')
    }
    if (!ACCEPTED_IMAGE_TYPES.includes(input.mediaType)) {
      throw new AttachmentError(`Unsupported image media type: ${input.mediaType}`, 'UNSUPPORTED_IMAGE_TYPE')
    }
  }

  async saveImage(input: SaveImageAttachment): Promise<ImageAttachmentRef> {
    await this.validateImage(input)
    const meta = detectImageMeta(input.data, input.mediaType)
    const saved = await this.repo.saveAttachment({
      tenantId: this.tenantId,
      kind: 'image',
      bytes: input.data,
      mediaType: meta.mediaType,
      filename: input.name ?? null,
      width: meta.width,
      height: meta.height,
    })
    return {
      attachmentId: AttachmentId(saved.attachmentId),
      mediaType: (saved.mediaType as ImageMediaType) ?? meta.mediaType,
      bytes: saved.byteSize,
      width: saved.width ?? meta.width,
      height: saved.height ?? meta.height,
      ...(input.name ? { name: input.name } : {}),
    }
  }

  async readImage(ref: ImageAttachmentRef, signal?: AbortSignal): Promise<StoredImageAttachment> {
    signal?.throwIfAborted()
    const rec = await this.repo.readAttachment(this.tenantId, String(ref.attachmentId))
    if (!rec) {
      throw new AttachmentError(`Image attachment not found: ${String(ref.attachmentId)}`, 'ATTACHMENT_NOT_FOUND')
    }
    return {
      ref: {
        ...ref,
        bytes: rec.byteSize,
        width: rec.width ?? ref.width,
        height: rec.height ?? ref.height,
      },
      data: new Uint8Array(rec.bytes),
    }
  }

  override async readImageRequest(
    ref: ImageAttachmentRef,
    target: ImageRequestTarget,
    signal?: AbortSignal,
  ): Promise<RequestImageAttachment> {
    const stored = await this.readImage(ref, signal)
    const variantHash = crypto
      .createHash('sha256')
      .update(`${String(ref.attachmentId)}:${target.width}x${target.height}:${target.maxImageBytes}`)
      .digest('hex')
      .slice(0, 32)
    return {
      attachment: stored.ref,
      data: stored.data,
      mediaType: stored.ref.mediaType,
      bytes: stored.data.byteLength,
      width: stored.ref.width,
      height: stored.ref.height,
      depth: 'uchar',
      space: 'srgb',
      hasAlpha: stored.ref.mediaType === 'image/png' || stored.ref.mediaType === 'image/webp',
      variantId: ImageVariantId(variantHash),
    }
  }

  override async saveFile(input: SaveFileAttachment): Promise<FileAttachmentRef> {
    const saved = await this.repo.saveAttachment({
      tenantId: this.tenantId,
      kind: 'file',
      bytes: input.data,
      filename: input.name ?? 'file',
    })
    return {
      attachmentId: AttachmentId(saved.attachmentId),
      name: saved.filename ?? input.name ?? 'file',
      bytes: saved.byteSize,
    }
  }

  override async saveFileStream(input: SaveFileStreamAttachment): Promise<FileAttachmentRef> {
    const chunks: Buffer[] = []
    for await (const chunk of input.data) {
      input.signal?.throwIfAborted()
      chunks.push(Buffer.from(chunk))
    }
    return this.saveFile({ data: Buffer.concat(chunks), name: input.name })
  }

  override async *readFileStream(ref: FileAttachmentRef, signal?: AbortSignal): AsyncIterable<Uint8Array> {
    signal?.throwIfAborted()
    const rec = await this.repo.readAttachment(this.tenantId, String(ref.attachmentId))
    if (!rec) {
      throw new AttachmentError(`File attachment not found: ${String(ref.attachmentId)}`, 'ATTACHMENT_NOT_FOUND')
    }
    yield new Uint8Array(rec.bytes)
  }
}
