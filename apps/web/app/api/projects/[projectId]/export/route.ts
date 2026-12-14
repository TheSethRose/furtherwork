import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { BundleError, exportProjectBundle } from "@furtherwork/core/bundles";
import {
  bundleErrorResponse,
  bundleRootDir,
  getBundleAttachmentStore,
} from "../../../../../server/bundle-store";
import { getWebSql } from "../../../../../server/db";
import { apiHandler } from "../../../../../server/http";
import { json, requireAuth } from "../../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = { projectId: string };

/**
 * Writes one snapshot of a project into a fresh folder under FILE_ROOT/bundles.
 * The response carries names and counts only, never a host path.
 */
export const POST = apiHandler<Params>(
  "projects.export.create",
  async ({ request, params: { projectId }, requestId }) => {
    const { account } = await requireAuth(request);
    try {
      const bundleId = randomUUID();
      const outputDir = join(bundleRootDir(), bundleId);
      const result = await exportProjectBundle(
        getWebSql(),
        getBundleAttachmentStore(),
        { viewerActorId: account.actorId, projectId, outputDir },
      );
      return json({
        bundleId,
        manifest: result.manifest,
        counts: {
          revisions: result.summary.revisionCount,
          links: result.summary.linkCount,
          attachments: result.summary.attachmentCount,
          reviews: result.summary.reviewCount,
          conclusions: result.summary.conclusionCount,
          entries: result.summary.entryCount,
          totalBytes: result.summary.totalBytes,
        },
        omissions: result.manifest.omissions,
        integrityNote: result.integrityNote,
      });
    } catch (error) {
      if (error instanceof BundleError)
        return bundleErrorResponse(error, requestId);
      throw error;
    }
  },
);
