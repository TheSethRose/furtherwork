import { readRuntimeConfig } from "@furtherwork/core/config";
import {
  SizeLimitExceededError,
  uploadAttachment,
} from "@furtherwork/core/records";
import { getWebSql } from "../../../../../server/db";
import {
  apiHandler,
  getAttachmentStore,
  invalidField,
  signUploadToken,
} from "../../../../../server/http";
import { json, requireAuth } from "../../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const DEFAULT_TYPE = "application/octet-stream";
/** Room for multipart boundaries and part headers around the file. */
const MULTIPART_OVERHEAD_BYTES = 64 * 1024;

type Bytes = ReadableStream<Uint8Array<ArrayBuffer>>;

/** The platform parser holds the form in memory, so cap it while it reads. */
async function readMultipartFile(
  request: Request,
  maxBytes: number,
): Promise<File> {
  let received = 0;
  let tooLarge = false;
  const capped = request.body?.pipeThrough(
    new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
      transform(chunk, controller) {
        received += chunk.byteLength;
        tooLarge = received > maxBytes + MULTIPART_OVERHEAD_BYTES;
        if (tooLarge) controller.error(new SizeLimitExceededError(maxBytes));
        else controller.enqueue(chunk);
      },
    }),
  );
  const contentType = request.headers.get("content-type") ?? "";
  const form = await new Response(capped ?? null, {
    headers: { "content-type": contentType },
  })
    .formData()
    .catch(() => null);
  if (tooLarge) throw new SizeLimitExceededError(maxBytes);
  const file = form?.get("file");
  if (!(file instanceof File)) throw invalidField("file", "A file is required");
  return file;
}

function readFileName(request: Request): string {
  try {
    return decodeURIComponent(request.headers.get("x-file-name") ?? "");
  } catch {
    throw invalidField("x-file-name", "Name must be percent-encoded");
  }
}

/** Takes a form with a `file` field, or raw bytes named by `x-file-name`. */
async function readUpload(
  request: Request,
  maxBytes: number,
): Promise<{ filename: string; mediaType: string; stream: Bytes | [] }> {
  const contentType = request.headers.get("content-type") ?? "";
  const isForm = /^multipart\/form-data\b/i.test(contentType);
  // Refusing before the body is read lets the client receive the 413. Stopping
  // halfway can reset the connection, so only undeclared lengths get that far.
  const declared = Number(request.headers.get("content-length"));
  if (declared > maxBytes + (isForm ? MULTIPART_OVERHEAD_BYTES : 0)) {
    throw new SizeLimitExceededError(maxBytes);
  }
  if (isForm) {
    const file = await readMultipartFile(request, maxBytes);
    return {
      filename: file.name,
      mediaType: file.type || DEFAULT_TYPE,
      stream: file.stream(),
    };
  }
  return {
    filename: readFileName(request),
    mediaType: contentType || DEFAULT_TYPE,
    stream: request.body ?? [],
  };
}

export const POST = apiHandler<{ projectId: string }>(
  "projects.attachments.upload",
  async ({ request, params: { projectId } }) => {
    const { actorId } = (await requireAuth(request)).account;
    const { maxUploadBytes: maxBytes } = readRuntimeConfig(process.env);
    const attachment = await uploadAttachment(
      getAttachmentStore(),
      getWebSql(),
      {
        ...(await readUpload(request, maxBytes)),
        actorId,
        projectId,
        maxBytes,
      },
    );
    const { sha256, sizeBytes } = attachment;
    const uploadToken = signUploadToken({
      actorId,
      projectId,
      sha256,
      sizeBytes,
    });
    return json({ attachment, uploadToken }, { status: 201 });
  },
);
