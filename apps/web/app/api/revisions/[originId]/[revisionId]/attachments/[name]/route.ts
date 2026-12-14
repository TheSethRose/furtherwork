import { Readable } from "node:stream";
import { AccessError } from "@furtherwork/core/access";
import { openAttachmentDownload } from "@furtherwork/core/records";
import { getWebSql } from "../../../../../../../server/db";
import {
  apiHandler,
  downloadHeaders,
  getAttachmentStore,
  readViewer,
} from "../../../../../../../server/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = { originId: string; revisionId: string; name: string };

export const GET = apiHandler<Params>(
  "revisions.attachments.download",
  async ({ request, params: { originId, revisionId, name } }) => {
    const file = await openAttachmentDownload(
      getAttachmentStore(),
      getWebSql(),
      {
        viewerActorId: await readViewer(request),
        originId,
        revisionId,
        name,
      },
    );
    if (!file) throw new AccessError("not_found");
    const { stream, ...details } = file;
    const body = Readable.toWeb(Readable.from(stream)) as ReadableStream;
    return new Response(body, {
      headers: downloadHeaders(details),
    });
  },
);
