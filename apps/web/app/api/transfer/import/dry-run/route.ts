import type { Id } from "@furtherwork/contracts";
import { BundleError, dryRunImportBundle } from "@furtherwork/core/bundles";
import {
  bundleErrorResponse,
  parseBundleId,
  resolveBundleDir,
} from "../../../../../server/bundle-store";
import { getWebSql } from "../../../../../server/db";
import { apiHandler } from "../../../../../server/http";
import { json, readJson, requireAuth } from "../../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Body = { bundleId?: unknown; targetProjectId?: unknown };

/** Reports what an import would do. Writes no rows, files, or indexes. */
export const POST = apiHandler(
  "transfer.import.dry-run",
  async ({ request, requestId }) => {
    const { account } = await requireAuth(request);
    try {
      const body = await readJson<Body>(request);
      const bundleId = parseBundleId(body.bundleId);
      const targetProjectId =
        typeof body.targetProjectId === "string"
          ? (body.targetProjectId as Id)
          : undefined;
      const plan = await dryRunImportBundle(getWebSql(), {
        actorId: account.actorId,
        bundleDir: resolveBundleDir(bundleId),
        ...(targetProjectId === undefined ? {} : { targetProjectId }),
      });
      const { bundleDir: _hostPath, ...rest } = plan;
      return json({ plan: { ...rest, bundleId } });
    } catch (error) {
      if (error instanceof BundleError)
        return bundleErrorResponse(error, requestId);
      throw error;
    }
  },
);
