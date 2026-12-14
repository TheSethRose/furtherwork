import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { bundleManifestSchema } from "@furtherwork/contracts";
import { authorizeDbAction } from "@furtherwork/core/access";
import { bundleProjectFileSchema } from "@furtherwork/core/bundles";
import {
  listStoredBundleIds,
  resolveBundleDir,
} from "../../../../server/bundle-store";
import { getWebSql } from "../../../../server/db";
import { apiHandler } from "../../../../server/http";
import { json, requireAuth } from "../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface StoredBundle {
  bundleId: string;
  projectId: string;
  projectTitle: string;
  revisionCount: number;
  omissionsCount: number;
}

/**
 * Reads only the manifest and project files. A folder that fails either schema
 * is not offered at all, and a title never reaches someone who cannot read the
 * project it belongs to.
 */
async function readStoredBundle(
  bundleId: string,
): Promise<StoredBundle | null> {
  try {
    const dir = resolveBundleDir(bundleId);
    const manifest = bundleManifestSchema.parse(
      JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")),
    );
    const project = bundleProjectFileSchema.parse(
      JSON.parse(await readFile(join(dir, "project.json"), "utf8")),
    );
    if (project.projectId !== manifest.projectId) return null;
    return {
      bundleId,
      projectId: project.projectId,
      projectTitle: project.title,
      revisionCount: manifest.entries.filter((entry) =>
        entry.path.startsWith("revisions/"),
      ).length,
      omissionsCount: manifest.omissions.length,
    };
  } catch {
    return null;
  }
}

export const GET = apiHandler("transfer.bundles.list", async ({ request }) => {
  const { account } = await requireAuth(request);
  const sql = getWebSql();
  const bundles: StoredBundle[] = [];
  for (const bundleId of await listStoredBundleIds()) {
    const stored = await readStoredBundle(bundleId);
    if (!stored) continue;
    if (!account.isAdmin) {
      const { allowed } = await authorizeDbAction(sql, {
        actorId: account.actorId,
        projectId: stored.projectId,
        action: "project.read",
      });
      if (!allowed) continue;
    }
    bundles.push(stored);
  }
  return json({ bundles });
});
