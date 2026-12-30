import crypto from 'node:crypto'
import type pg from 'pg'

export type AttachmentKind = 'image' | 'file'
export type AttachmentStorageDriverName = 'pg' | 's3' | 'local'

export interface StoredAttachmentMeta {
  tenantId: string
  attachmentId: string
  kind: AttachmentKind
  storageDriver: AttachmentStorageDriverName
  mediaType: string | null
  filename: string | null
  byteSize: number
  width: number | null
  height: number | null
  objectKey: string | null
  metadata: Record<string, unknown>
  createdAt: string
}

export interface StoredAttachmentRecord extends StoredAttachmentMeta {
  bytes: Buffer
}

/**
 * Pluggable blob driver interface for the `ctx.attachments` Seam.
 * Default implementation persists inline in PostgreSQL (`attachments.content_bytes`)
 * so every Worker node reads identical immutable blobs with zero local-disk coupling;
 * production clusters can swap in an S3/R2/GCS driver via `DSH_ATTACHMENT_DRIVER=s3`
 * without changing any caller or session log reference.
 */
export interface AttachmentBlobDriver {
  readonly name: AttachmentStorageDriverName
  putBlob(tenantId: string, attachmentId: string, bytes: Buffer): Promise<{ objectKey: string | null; inlineBytes: Buffer | null }>
  getBlob(tenantId: string, attachmentId: string, objectKey: string | null, inlineBytes: Buffer | null): Promise<Buffer>
}

export class PgInlineBlobDriver implements AttachmentBlobDriver {
  readonly name: AttachmentStorageDriverName = 'pg'

  async putBlob(_tenantId: string, _attachmentId: string, bytes: Buffer) {
    return { objectKey: null, inlineBytes: bytes }
  }

  async getBlob(_tenantId: string, _attachmentId: string, _objectKey: string | null, inlineBytes: Buffer | null): Promise<Buffer> {
    if (!inlineBytes) {
      throw new Error('Attachment inline payload missing from PostgreSQL')
    }
    return inlineBytes
  }
}

export interface S3BlobDriverConfig {
  bucket: string
  endpoint?: string
  region?: string
  prefix?: string
}

/**
 * Standard S3/R2/GCS Seam placeholder.
 * Keeps `tenantId/<attachmentId>` key layout standardized so enabling external object
 * storage requires only wiring credentials + an S3 SDK client.
 */
export class S3BlobDriverPlaceholder implements AttachmentBlobDriver {
  readonly name: AttachmentStorageDriverName = 's3'
  constructor(private readonly config: S3BlobDriverConfig) {}

  objectKeyFor(tenantId: string, attachmentId: string): string {
    const prefix = (this.config.prefix ?? 'dsh-attachments').replace(/^\/+|\/+$/g, '')
    return `${prefix}/${tenantId}/${attachmentId}`
  }

  async putBlob(tenantId: string, attachmentId: string, _bytes: Buffer): Promise<{ objectKey: string | null; inlineBytes: Buffer | null }> {
    throw new Error(
      `S3 attachment driver slot (${this.config.bucket}/${this.objectKeyFor(tenantId, attachmentId)}) is reserved; configure an S3 client or set DSH_ATTACHMENT_DRIVER=pg`,
    )
  }

  async getBlob(tenantId: string, attachmentId: string, objectKey: string | null): Promise<Buffer> {
    throw new Error(
      `S3 attachment driver slot (${this.config.bucket}/${objectKey ?? this.objectKeyFor(tenantId, attachmentId)}) is reserved; configure an S3 client or set DSH_ATTACHMENT_DRIVER=pg`,
    )
  }
}

/**
 * Tenant-isolated attachment repository (`attachments` table + pluggable blob driver).
 * Content-addressed by sha256 digest so re-uploads are idempotent and Worker failover
 * never produces 404 images/files.
 */
export class PgAttachmentRepository {
  constructor(
    private readonly pool: pg.Pool,
    private readonly driver: AttachmentBlobDriver = new PgInlineBlobDriver(),
  ) {}

  get driverName(): AttachmentStorageDriverName {
    return this.driver.name
  }

  async saveAttachment(input: {
    tenantId: string
    kind: AttachmentKind
    bytes: Uint8Array
    mediaType?: string | null
    filename?: string | null
    width?: number | null
    height?: number | null
    attachmentId?: string
    metadata?: Record<string, unknown>
  }): Promise<StoredAttachmentMeta> {
    const buf = Buffer.isBuffer(input.bytes) ? input.bytes : Buffer.from(input.bytes)
    const attachmentId = input.attachmentId ?? crypto.createHash('sha256').update(buf).digest('hex')
    const stored = await this.driver.putBlob(input.tenantId, attachmentId, buf)

    const { rows } = await this.pool.query<{
      tenant_id: string
      attachment_id: string
      kind: AttachmentKind
      storage_driver: AttachmentStorageDriverName
      media_type: string | null
      filename: string | null
      byte_size: string
      width: number | null
      height: number | null
      object_key: string | null
      metadata_json: Record<string, unknown>
      created_at: Date
    }>(
      `INSERT INTO attachments (
         tenant_id, attachment_id, kind, storage_driver, media_type, filename,
         byte_size, width, height, object_key, content_bytes, metadata_json
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb)
       ON CONFLICT (tenant_id, attachment_id) DO UPDATE
         SET filename = COALESCE(EXCLUDED.filename, attachments.filename)
       RETURNING tenant_id, attachment_id, kind, storage_driver, media_type, filename,
                 byte_size, width, height, object_key, metadata_json, created_at`,
      [
        input.tenantId,
        attachmentId,
        input.kind,
        this.driver.name,
        input.mediaType ?? null,
        input.filename ?? null,
        buf.byteLength,
        input.width ?? null,
        input.height ?? null,
        stored.objectKey,
        stored.inlineBytes,
        JSON.stringify(input.metadata ?? {}),
      ],
    )
    const r = rows[0]!
    return {
      tenantId: r.tenant_id,
      attachmentId: r.attachment_id,
      kind: r.kind,
      storageDriver: r.storage_driver,
      mediaType: r.media_type,
      filename: r.filename,
      byteSize: Number(r.byte_size),
      width: r.width,
      height: r.height,
      objectKey: r.object_key,
      metadata: r.metadata_json ?? {},
      createdAt: r.created_at.toISOString(),
    }
  }

  async readAttachment(tenantId: string, attachmentId: string): Promise<StoredAttachmentRecord | null> {
    const { rows } = await this.pool.query<{
      tenant_id: string
      attachment_id: string
      kind: AttachmentKind
      storage_driver: AttachmentStorageDriverName
      media_type: string | null
      filename: string | null
      byte_size: string
      width: number | null
      height: number | null
      object_key: string | null
      content_bytes: Buffer | null
      metadata_json: Record<string, unknown>
      created_at: Date
    }>(
      `SELECT tenant_id, attachment_id, kind, storage_driver, media_type, filename,
              byte_size, width, height, object_key, content_bytes, metadata_json, created_at
       FROM attachments
       WHERE tenant_id = $1 AND attachment_id = $2`,
      [tenantId, attachmentId],
    )
    const r = rows[0]
    if (!r) return null
    const bytes = await this.driver.getBlob(r.tenant_id, r.attachment_id, r.object_key, r.content_bytes)
    return {
      tenantId: r.tenant_id,
      attachmentId: r.attachment_id,
      kind: r.kind,
      storageDriver: r.storage_driver,
      mediaType: r.media_type,
      filename: r.filename,
      byteSize: Number(r.byte_size),
      width: r.width,
      height: r.height,
      objectKey: r.object_key,
      metadata: r.metadata_json ?? {},
      createdAt: r.created_at.toISOString(),
      bytes,
    }
  }

  async getStorageUsageSummary(): Promise<{ totalCount: number; totalBytes: number; totalMb: number }> {
    const { rows } = await this.pool.query<{ cnt: string; bytes: string }>(
      `SELECT COUNT(*)::text AS cnt, COALESCE(SUM(byte_size), 0)::text AS bytes FROM attachments`,
    )
    const totalBytes = Number(rows[0]?.bytes ?? 0)
    return {
      totalCount: Number(rows[0]?.cnt ?? 0),
      totalBytes,
      totalMb: Math.round((totalBytes / (1024 * 1024)) * 100) / 100,
    }
  }
}
