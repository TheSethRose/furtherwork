import type { Id } from "@furtherwork/contracts";
import {
  findDuplicateSourceCandidates,
  type ResolveSourceInput,
  ReviewError,
  resolveSourceDuplicate,
} from "@furtherwork/core/review";
import { getWebSql } from "../../../../../server/db";
import {
  apiHandler,
  readOperationId,
  readViewer,
} from "../../../../../server/http";
import { json, readJson, requireAuth } from "../../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = { projectId: string };

/** The browser reads `error.code` and `error.message`. Never row data. */
const reviewError = (error: ReviewError, requestId: Id) =>
  json(
    {
      error: {
        code: error.code,
        message: error.message,
        requestId,
        retryable: false,
      },
    },
    { status: error.status },
  );

// Candidates only ever wait for a person to judge them.
export const GET = apiHandler<Params>(
  "projects.duplicateSources.list",
  async ({ request, params: { projectId }, requestId }) => {
    try {
      const candidates = await findDuplicateSourceCandidates(getWebSql(), {
        viewerActorId: await readViewer(request),
        projectId,
      });
      return json({ candidates });
    } catch (error) {
      if (error instanceof ReviewError) return reviewError(error, requestId);
      throw error;
    }
  },
);

export const POST = apiHandler<Params>(
  "projects.duplicateSources.resolve",
  async ({ request, params: { projectId }, requestId }) => {
    const { actorId } = (await requireAuth(request)).account;
    const body = await readJson<Record<string, unknown>>(request);
    const operationId = readOperationId(request, body.operationId);
    // Nothing here merges evidence; the person names both sides.
    const input = {
      actorId,
      operationId,
      projectId,
      normalizedSourceKey: body.normalizedSourceKey,
      revisionARef: body.revisionARef,
      revisionBRef: body.revisionBRef,
      disposition: body.disposition,
      note: body.note,
    } as unknown as ResolveSourceInput;
    try {
      const resolved = await resolveSourceDuplicate(getWebSql(), input);
      return json(
        { ...resolved, operationId },
        { status: resolved.replayed ? 200 : 201 },
      );
    } catch (error) {
      if (error instanceof ReviewError) return reviewError(error, requestId);
      throw error;
    }
  },
);
