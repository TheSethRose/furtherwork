import type { Id } from "@furtherwork/contracts";
import { BundleError, importProjectBundle } from "@furtherwork/core/bundles";
import {
  bundleErrorResponse,
  getBundleAttachmentStore,
  resolveBundleDir,
} from "../../../../server/bundle-store";
import { getWebSql } from "../../../../server/db";
import { apiHandler, readOperationId } from "../../../../server/http";
import { json, readJson, requireAuth } from "../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Body = {
  bundleId?: unknown;
  targetProjectId?: unknown;
  operationId?: unknown;
};

/** A repeat call with the same operation ID replays the first result. */
export const POST = apiHandler(
  "transfer.import",
  async ({ request, requestId }) => {
    const { account } = await requireAuth(request);
    try {
      const body = await readJson<Body>(request);
      const operationId = readOperationId(request, body.operationId);
      const targetProjectId =
        typeof body.targetProjectId === "string"
          ? (body.targetProjectId as Id)
          : undefined;
      const result = await importProjectBundle(
        getWebSql(),
        getBundleAttachmentStore(),
        {
          actorId: account.actorId,
          operationId,
          bundleDir: resolveBundleDir(body.bundleId),
          ...(targetProjectId === undefined ? {} : { targetProjectId }),
        },
      );
      return json({ result }, { status: result.replayed ? 200 : 201 });
    } catch (error) {
      if (error instanceof BundleError)
        return bundleErrorResponse(error, requestId);
      throw error;
    }
  },
);
