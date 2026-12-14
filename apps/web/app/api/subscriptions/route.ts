import type { Id } from "@furtherwork/contracts";
import {
  CorrectionError,
  listProjectSubscriptions,
  setProjectSubscription,
} from "@furtherwork/core/corrections";
import { getWebSql } from "../../../server/db";
import { apiHandler } from "../../../server/http";
import { json, readJson, requireAuth } from "../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = Record<string, never>;

/** The browser reads `error.code` and `error.message`. Never row data. */
const correctionError = (error: CorrectionError, requestId: Id) =>
  json(
    {
      error: {
        code: error.code,
        message: error.message,
        requestId,
        retryable: error.code === "busy",
      },
    },
    { status: error.status },
  );

// Leaves out projects this person can no longer read.
export const GET = apiHandler<Params>(
  "subscriptions.list",
  async ({ request, requestId }) => {
    const { actorId } = (await requireAuth(request)).account;
    try {
      const subscriptions = await listProjectSubscriptions(
        getWebSql(),
        actorId,
      );
      return json({ subscriptions });
    } catch (error) {
      if (error instanceof CorrectionError) {
        return correctionError(error, requestId);
      }
      throw error;
    }
  },
);

// Members hear about a project unless they mute it; anyone else who can read
// a public project hears about it after subscribing.
export const POST = apiHandler<Params>(
  "subscriptions.set",
  async ({ request, requestId }) => {
    const { actorId } = (await requireAuth(request)).account;
    const body = await readJson<Record<string, unknown>>(request);
    try {
      const subscription = await setProjectSubscription(getWebSql(), {
        actorId,
        projectId: body.projectId,
        muted: body.muted,
      } as unknown as { actorId: Id; projectId: Id; muted: boolean });
      return json(subscription);
    } catch (error) {
      if (error instanceof CorrectionError) {
        return correctionError(error, requestId);
      }
      throw error;
    }
  },
);
