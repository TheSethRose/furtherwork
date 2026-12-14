export type Sha256Digest = string;
export interface AttachmentRef {
  digest: Sha256Digest;
  byteLength: number;
}
/**
 * Overlapping write, finish and abort calls on one stage run in call order.
 * Each chunk is copied when write is called. A failed write or finish closes the
 * stage and discards its bytes, so the caller must start a new upload.
 */
export interface StagedUpload {
  write(chunk: Uint8Array): Promise<void>;
  abort(): Promise<void>;
}
export interface BeginOptions {
  maxBytes?: number | undefined;
}
export interface PutOptions {
  expectedDigest?: string;
  maxBytes?: number | undefined;
  signal?: AbortSignal;
}
export interface CleanupOptions {
  /** Narrows cleanup to older stages; it cannot shorten the inactivity lease. */
  before?: Date;
}
export interface AttachmentStore {
  begin(options?: BeginOptions): Promise<StagedUpload>;
  put(
    input: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
    options?: PutOptions,
  ): Promise<AttachmentRef>;
  /** Retries return the same ref, or reject if the expected digest differs. */
  finish(handle: StagedUpload, expectedDigest?: string): Promise<AttachmentRef>;
  abort(handle: StagedUpload): Promise<void>;
  read(digest: string): Promise<AsyncIterable<Uint8Array>>;
  stat(digest: string): Promise<AttachmentRef | null>;
  /** Removes stages whose inactivity lease expired, whichever process made them. */
  cleanupStale(options?: CleanupOptions): Promise<number>;
}
const DIGEST_RE = /^[0-9a-f]{64}$/;
export function assertSha256Digest(value: string): Sha256Digest {
  if (!DIGEST_RE.test(value)) throw new InvalidDigestError();
  return value;
}
export class AttachmentStoreError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}
export class InvalidDigestError extends AttachmentStoreError {
  constructor() {
    super("invalid_digest", "digest must be 64 lowercase hex");
  }
}
export class SizeLimitExceededError extends AttachmentStoreError {
  readonly limit: number;
  constructor(limit: number) {
    super("size_limit_exceeded", `upload exceeds ${limit} byte limit`);
    this.limit = limit;
  }
}
export class DigestMismatchError extends AttachmentStoreError {
  constructor() {
    super("digest_mismatch", "bytes do not match expected digest");
  }
}
export class AttachmentNotFoundError extends AttachmentStoreError {
  constructor() {
    super("not_found", "attachment not found");
  }
}
export class StagedUploadClosedError extends AttachmentStoreError {
  constructor() {
    super("stage_closed", "staged upload is no longer open");
  }
}
export class UnknownStagedUploadError extends AttachmentStoreError {
  constructor() {
    super("unknown_stage", "stage handle is not recognized");
  }
}
