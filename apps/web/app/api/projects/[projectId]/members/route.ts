import {
  AccessError,
  getProject,
  listMemberships,
  type UpsertMembershipInput,
  upsertMembership,
} from "@furtherwork/core/access";
import { getWebSql } from "../../../../../server/db";
import { withRequestLog } from "../../../../../server/request-log";
import {
  api,
  findProjectTarget,
  json,
  readJson,
  requireAuth,
} from "../../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Context = { params: Promise<{ projectId: string }> };
type Body = Pick<UpsertMembershipInput, "role"> & { username: string };

export const GET = (request: Request, ctx: Context) =>
  withRequestLog(
    "projects.members.list",
    api(async (req) => {
      const { actorId } = (await requireAuth(req)).account;
      const view = {
        viewerActorId: actorId,
        projectId: (await ctx.params).projectId,
      };
      const members = await listMemberships(getWebSql(), view);
      const project = await getProject(getWebSql(), view);
      const currentRole = members.find(
        (member) => member.actorId === actorId,
      )?.role;
      if (!project || !currentRole) throw new AccessError("forbidden");
      return json({ project, members, currentActorId: actorId, currentRole });
    }),
  )(request);

export const POST = (request: Request, ctx: Context) =>
  withRequestLog(
    "projects.members.upsert",
    api(async (req) => {
      const { actorId } = (await requireAuth(req)).account;
      const { projectId } = await ctx.params;
      const { username, role } = await readJson<Body>(req);
      const target = await findProjectTarget(
        { actorId, projectId, action: "project.membership.manage" },
        username,
      );
      await upsertMembership(getWebSql(), {
        actorId,
        projectId,
        targetActorId: target.actorId,
        role,
      });
      const members = await listMemberships(getWebSql(), {
        viewerActorId: actorId,
        projectId,
      });
      const member = members.find((entry) => entry.actorId === target.actorId);
      if (!member) throw new AccessError("not_found");
      return json({ member });
    }),
  )(request);
