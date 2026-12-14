"use client";

import { Button } from "@ui-sdk/react/button";
import { Checkbox } from "@ui-sdk/react/checkbox";
import { Field, FieldLabel } from "@ui-sdk/react/field";
import { Input } from "@ui-sdk/react/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@ui-sdk/react/select";
import { Switch, SwitchThumb } from "@ui-sdk/react/switch";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import {
  StatusBadge,
  type StatusIcon,
  type StatusTone,
} from "../../components/badges";
import { DateTime } from "../../components/date-time";
import { Disclosure } from "../../components/disclosure";
import { EmptyState } from "../../components/empty-state";
import {
  AgentsIcon,
  CheckIcon,
  KeyIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  RotateIcon,
  ShieldIcon,
  ToolIcon,
  XIcon,
} from "../../components/icons";
import { MetaItem, MetaRow } from "../../components/meta";
import { Mono } from "../../components/mono";
import { PageHeader } from "../../components/page-header";
import { Person } from "../../components/person";
import { Section } from "../../components/section";
import { StatRow, StatTile } from "../../components/stats";
import {
  ApiError,
  errorMessage,
  listProjects,
  type VisibleProject,
} from "../account/api";
import "./admin.css";
import {
  type AgentGrant,
  actionLabel,
  boundaryLabel,
  type EnforcementBoundary,
  type GrantLimitsInput,
  issueAgentGrant,
  listOwnerAgents,
  type OwnedAgent,
  type ProjectAutomationControls,
  registerAgent,
  revokeAgentGrant,
  revokeAllOwnerGrants,
  rotateAgentCredential,
  setAgentGrantPaused,
  setProjectAutomationControls,
  shortId,
} from "./api";

type IssuedToken = {
  token: string;
  tokenPrefix: string;
  grantId: string;
  expiresAt: string;
};

type GrantState = "active" | "paused" | "expired" | "revoked";

const GRANT_STATE_BADGES: Record<
  GrantState,
  { tone: StatusTone; icon: StatusIcon }
> = {
  active: { tone: "success", icon: "check" },
  paused: { tone: "warning", icon: "pause" },
  expired: { tone: "neutral", icon: "clock" },
  revoked: { tone: "danger", icon: "x" },
};

function grantState(grant: AgentGrant): GrantState {
  if (grant.revokedAt !== null) return "revoked";
  if (grant.pausedAt !== null) return "paused";
  return new Date(grant.expiresAt).getTime() <= Date.now()
    ? "expired"
    : "active";
}

function countValue(value: string): number | null {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) return null;
  return parsed;
}

function hourValue(value: string): number | null | undefined {
  if (value.trim() === "") return null;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 23) return undefined;
  return parsed;
}

export function AgentsView() {
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [signedOut, setSignedOut] = useState(false);
  const [agents, setAgents] = useState<OwnedAgent[]>([]);
  const [actions, setActions] = useState<string[]>([]);
  const [boundary, setBoundary] = useState<EnforcementBoundary | null>(null);
  const [projects, setProjects] = useState<VisibleProject[]>([]);
  const [issued, setIssued] = useState<IssuedToken | null>(null);

  const [agentName, setAgentName] = useState("");
  const [grantAgentId, setGrantAgentId] = useState("");
  const [grantProjectId, setGrantProjectId] = useState("");
  const [grantActions, setGrantActions] = useState<string[]>(["project.read"]);
  const [expiryDays, setExpiryDays] = useState("30");
  const [startHour, setStartHour] = useState("");
  const [endHour, setEndHour] = useState("");
  const [maxConcurrency, setMaxConcurrency] = useState("1");
  const [maxRequestsPerHour, setMaxRequestsPerHour] = useState("120");
  const [maxWorkSubmissionsPerDay, setMaxWorkSubmissionsPerDay] =
    useState("20");

  const [controlProjectId, setControlProjectId] = useState("");
  const [suspended, setSuspended] = useState(false);
  const [maxUnresolvedReviews, setMaxUnresolvedReviews] = useState("5");
  const [retryAfterSeconds, setRetryAfterSeconds] = useState("60");
  const [controls, setControls] = useState<ProjectAutomationControls | null>(
    null,
  );

  const load = useCallback(async () => {
    const [owned, visible] = await Promise.all([
      listOwnerAgents(),
      listProjects(),
    ]);
    setAgents(owned.agents);
    setActions(owned.actions);
    setBoundary(owned.enforcementBoundary);
    setProjects(visible.projects);
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await load();
        if (!cancelled) setSignedOut(false);
      } catch (loadError) {
        if (cancelled) return;
        if (
          loadError instanceof ApiError &&
          ["unauthorized", "unauthenticated"].includes(loadError.code)
        ) {
          setSignedOut(true);
        } else {
          setError(errorMessage(loadError));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [load]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (actionError) {
      setError(errorMessage(actionError));
    } finally {
      setBusy(false);
    }
  }

  function onRegister() {
    void run(async () => {
      const name = agentName.trim();
      if (name === "") {
        setError("Give the agent a name.");
        return;
      }
      const created = await registerAgent({ displayName: name });
      setAgentName("");
      setGrantAgentId(created.agent.agentId);
      await load();
    });
  }

  function onIssue() {
    void run(async () => {
      const limits: GrantLimitsInput = {};
      const start = hourValue(startHour);
      const end = hourValue(endHour);
      if (start === undefined || end === undefined) {
        setError("Hours must be whole numbers from 0 to 23.");
        return;
      }
      if ((start === null) !== (end === null)) {
        setError("Set both hours, or leave both empty.");
        return;
      }
      if (start !== null && end !== null) {
        if (start === end) {
          setError("The start and end hours must be different.");
          return;
        }
        limits.allowedStartHour = start;
        limits.allowedEndHour = end;
      }
      const concurrency = countValue(maxConcurrency);
      const perHour = countValue(maxRequestsPerHour);
      const perDay = countValue(maxWorkSubmissionsPerDay);
      const days = countValue(expiryDays);
      if (
        concurrency === null ||
        perHour === null ||
        perDay === null ||
        days === null
      ) {
        setError("Limits must be whole numbers of at least 1.");
        return;
      }
      if (grantAgentId === "" || grantProjectId === "") {
        setError("Choose an agent and a project.");
        return;
      }
      if (grantActions.length === 0) {
        setError("Choose at least one action.");
        return;
      }
      limits.maxConcurrency = concurrency;
      limits.maxRequestsPerHour = perHour;
      limits.maxWorkSubmissionsPerDay = perDay;
      const result = await issueAgentGrant({
        agentId: grantAgentId,
        projectId: grantProjectId,
        actions: grantActions,
        expiresAt: new Date(
          Date.now() + days * 24 * 60 * 60 * 1000,
        ).toISOString(),
        limits,
      });
      setIssued({
        token: result.token,
        tokenPrefix: result.tokenPrefix,
        grantId: result.grant.grantId,
        expiresAt: result.grant.expiresAt,
      });
      await load();
    });
  }

  function onRotate(grant: AgentGrant) {
    void run(async () => {
      const rotated = await rotateAgentCredential(grant.grantId);
      setIssued({
        token: rotated.token,
        tokenPrefix: rotated.tokenPrefix,
        grantId: rotated.grantId,
        expiresAt: rotated.expiresAt,
      });
      await load();
    });
  }

  function onTogglePaused(grant: AgentGrant) {
    void run(async () => {
      await setAgentGrantPaused(grant.grantId, grant.pausedAt === null);
      await load();
    });
  }

  function onRevoke(grant: AgentGrant) {
    void run(async () => {
      await revokeAgentGrant(grant.grantId);
      await load();
    });
  }

  function onRevokeAll(agent: OwnedAgent) {
    void run(async () => {
      await revokeAllOwnerGrants({ agentId: agent.agentId });
      await load();
    });
  }

  function onApplyControls() {
    void run(async () => {
      if (controlProjectId === "") {
        setError("Choose a project.");
        return;
      }
      const unresolved = countValue(maxUnresolvedReviews);
      const retry = countValue(retryAfterSeconds);
      if (unresolved === null || retry === null) {
        setError("Both numbers must be whole numbers of at least 1.");
        return;
      }
      const result = await setProjectAutomationControls(controlProjectId, {
        automatedSubmissionsSuspended: suspended,
        maxUnresolvedReviews: unresolved,
        retryAfterSeconds: retry,
      });
      setControls(result.controls);
    });
  }

  const ownedProjects = projects.filter((project) => project.role === "owner");
  const grantProjects = projects.filter((project) => project.role !== null);
  const projectTitle = (projectId: string) =>
    projects.find((project) => project.id === projectId)?.title ??
    shortId(projectId);

  if (loading) return <p className="muted">Loading…</p>;

  const totalGrants = agents.reduce(
    (count, agent) => count + agent.grants.length,
    0,
  );
  const activeGrants = agents.reduce(
    (count, agent) =>
      count +
      agent.grants.filter((grant) => grantState(grant) === "active").length,
    0,
  );
  const suspendedAgents = agents.filter((agent) => agent.suspended).length;

  return (
    <>
      <PageHeader
        icon={
          <span className="kind-icon kind-tone" data-size={40}>
            <AgentsIcon size={22} />
          </span>
        }
        title="Agents"
      />
      {error === null ? null : (
        <p className="banner banner-error" role="alert">
          {error}
        </p>
      )}

      {signedOut ? (
        <Section
          icon={<AgentsIcon />}
          label="Sign in"
          title="Sign in to manage agents"
          variant="card"
        >
          <p>
            <Link className="text-link" href="/account">
              Account
            </Link>
          </p>
        </Section>
      ) : (
        <>
          {issued === null ? null : (
            <section className="card" aria-label="New access key" role="status">
              <div className="row-between">
                <h2>New access key</h2>
                <Button type="button" onClick={() => setIssued(null)}>
                  Dismiss
                </Button>
              </div>
              <p className="muted">
                Copy this key now. It won't be shown again.
              </p>
              <div className="codes-block">
                <pre>{issued.token}</pre>
              </div>
              <MetaRow>
                <MetaItem icon={<KeyIcon />} label="Key starts with">
                  {issued.tokenPrefix}
                </MetaItem>
                <MetaItem label="Access">
                  <Mono title={issued.grantId}>{shortId(issued.grantId)}</Mono>
                </MetaItem>
                <MetaItem icon={<CheckIcon />} label="Expires">
                  <DateTime value={issued.expiresAt} />
                </MetaItem>
              </MetaRow>
            </section>
          )}

          <StatRow>
            <StatTile
              icon={<AgentsIcon />}
              label="Agents"
              value={agents.length}
            />
            <StatTile
              icon={<KeyIcon />}
              label="Access given"
              value={totalGrants}
            />
            <StatTile
              icon={<CheckIcon />}
              label="Active access"
              tone="success"
              value={activeGrants}
            />
            <StatTile
              icon={<PauseIcon />}
              label="Suspended"
              tone={suspendedAgents > 0 ? "danger" : "neutral"}
              value={suspendedAgents}
            />
          </StatRow>

          <div className="split">
            <div className="flow">
              <Section
                count={agents.length}
                icon={<AgentsIcon />}
                label="Agents and access"
                title="Agents and access"
              >
                {agents.length === 0 ? (
                  <EmptyState icon={<AgentsIcon />}>No agents yet.</EmptyState>
                ) : (
                  agents.map((agent) => (
                    <div className="agent-block" key={agent.agentId}>
                      <div className="agent-head">
                        <h3 className="agent-name">
                          <Person agent name={agent.displayName} size={28} />
                        </h3>
                        {agent.suspended ? (
                          <StatusBadge icon="pause" tone="danger">
                            Suspended
                          </StatusBadge>
                        ) : null}
                        <Mono title={agent.agentId}>
                          {shortId(agent.agentId)}
                        </Mono>
                        <span className="agent-head-end">
                          <Button
                            data-variant="destructive"
                            type="button"
                            disabled={busy || agent.grants.length === 0}
                            onClick={() => onRevokeAll(agent)}
                          >
                            <XIcon />
                            Revoke all
                          </Button>
                        </span>
                      </div>
                      {agent.grants.length === 0 ? (
                        <p className="muted">No access yet.</p>
                      ) : (
                        <div className="table-wrap">
                          <table className="data agents-grants-table">
                            <thead>
                              <tr>
                                <th scope="col">Project</th>
                                <th scope="col">Actions</th>
                                <th scope="col">Expires</th>
                                <th scope="col">State</th>
                                <th scope="col">Access keys</th>
                                <th scope="col">Controls</th>
                              </tr>
                            </thead>
                            <tbody>
                              {agent.grants.map((grant) => {
                                const state = grantState(grant);
                                const badge = GRANT_STATE_BADGES[state];
                                const live =
                                  state === "active" || state === "paused";
                                return (
                                  <tr key={grant.grantId}>
                                    <td>{projectTitle(grant.projectId)}</td>
                                    <td>
                                      {grant.actions
                                        .map(actionLabel)
                                        .join(", ")}
                                    </td>
                                    <td>
                                      <DateTime value={grant.expiresAt} />
                                    </td>
                                    <td>
                                      <StatusBadge
                                        icon={badge.icon}
                                        tone={badge.tone}
                                      >
                                        {state[0]?.toUpperCase()}
                                        {state.slice(1)}
                                      </StatusBadge>
                                    </td>
                                    <td className="agents-token">
                                      {grant.activeCredentials.length === 0 ? (
                                        <span className="muted">None</span>
                                      ) : (
                                        grant.activeCredentials
                                          .map(
                                            (credential) =>
                                              credential.tokenPrefix,
                                          )
                                          .join(", ")
                                      )}
                                    </td>
                                    <td>
                                      <div className="grant-controls">
                                        <Button
                                          type="button"
                                          disabled={busy || !live}
                                          aria-label={`${grant.pausedAt === null ? "Pause" : "Resume"} access: ${projectTitle(grant.projectId)}`}
                                          onClick={() => onTogglePaused(grant)}
                                        >
                                          <span className="btn-icon">
                                            {grant.pausedAt === null ? (
                                              <PauseIcon />
                                            ) : (
                                              <PlayIcon />
                                            )}
                                          </span>
                                          {grant.pausedAt === null
                                            ? "Pause"
                                            : "Resume"}
                                        </Button>
                                        <Button
                                          type="button"
                                          disabled={busy || !live}
                                          aria-label={`Replace key: ${projectTitle(grant.projectId)}`}
                                          onClick={() => onRotate(grant)}
                                        >
                                          <span className="btn-icon">
                                            <RotateIcon />
                                          </span>
                                          Replace key
                                        </Button>
                                        <Button
                                          data-variant="destructive"
                                          type="button"
                                          disabled={busy || state === "revoked"}
                                          aria-label={`Revoke access: ${projectTitle(grant.projectId)}`}
                                          onClick={() => onRevoke(grant)}
                                        >
                                          <span className="btn-icon">
                                            <XIcon />
                                          </span>
                                          Revoke
                                        </Button>
                                      </div>
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>
                  ))
                )}
              </Section>

              {boundary === null ? null : (
                <Section
                  icon={<ShieldIcon />}
                  label="Who enforces each limit"
                  title="Who enforces each limit"
                >
                  <div className="boundary-grid">
                    <div>
                      <h3>Enforced by this server</h3>
                      <ul className="boundary-list">
                        {boundary.serverEnforced.map((key) => (
                          <li key={key}>
                            <ShieldIcon size={14} />
                            {boundaryLabel(key)}
                          </li>
                        ))}
                      </ul>
                    </div>
                    <div>
                      <h3>Handled by your own agent software</h3>
                      <ul className="boundary-list">
                        {boundary.ownerRunnerOwned.map((key) => (
                          <li key={key}>
                            <AgentsIcon size={14} />
                            {boundaryLabel(key)}
                          </li>
                        ))}
                      </ul>
                    </div>
                  </div>
                </Section>
              )}
            </div>

            <aside
              aria-label="Agent forms"
              className="aside-panel admin-aside-static"
            >
              <Section
                icon={<PlusIcon />}
                label="Register an agent"
                title="Register an agent"
              >
                <div className="form-stack">
                  <Field>
                    <FieldLabel>Display name</FieldLabel>
                    <Input
                      name="agent-name"
                      value={agentName}
                      onValueChange={setAgentName}
                      placeholder="Research assistant"
                    />
                  </Field>
                  <div>
                    <Button
                      data-variant="solid"
                      type="button"
                      disabled={busy}
                      onClick={onRegister}
                    >
                      <PlusIcon />
                      Register
                    </Button>
                  </div>
                </div>
              </Section>

              <Section
                icon={<KeyIcon />}
                label="Give an agent access"
                title="Give an agent access"
              >
                <div className="form-stack">
                  <Field>
                    <FieldLabel>Agent</FieldLabel>
                    <Select
                      items={agents.map((agent) => ({
                        value: agent.agentId,
                        label: agent.displayName,
                      }))}
                      value={grantAgentId === "" ? null : grantAgentId}
                      onValueChange={(next) => setGrantAgentId(next ?? "")}
                    >
                      <SelectTrigger aria-label="Agent">
                        <SelectValue placeholder="Select an agent" />
                      </SelectTrigger>
                      <SelectContent>
                        {agents.map((agent) => (
                          <SelectItem key={agent.agentId} value={agent.agentId}>
                            {agent.displayName}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field>
                    <FieldLabel>Project</FieldLabel>
                    <Select
                      items={grantProjects.map((project) => ({
                        value: project.id,
                        label: project.title,
                      }))}
                      value={grantProjectId === "" ? null : grantProjectId}
                      onValueChange={(next) => setGrantProjectId(next ?? "")}
                    >
                      <SelectTrigger aria-label="Project">
                        <SelectValue placeholder="Select a project" />
                      </SelectTrigger>
                      <SelectContent>
                        {grantProjects.map((project) => (
                          <SelectItem key={project.id} value={project.id}>
                            {project.title}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>

                  <div className="stack">
                    {actions.map((action) => (
                      <Field key={action}>
                        <Checkbox
                          checked={grantActions.includes(action)}
                          onCheckedChange={(checked) =>
                            setGrantActions((current) =>
                              checked === true
                                ? [...current, action]
                                : current.filter((entry) => entry !== action),
                            )
                          }
                        />
                        <FieldLabel>{actionLabel(action)}</FieldLabel>
                      </Field>
                    ))}
                  </div>

                  <Field>
                    <FieldLabel>Expires in days</FieldLabel>
                    <Input
                      name="expiry-days"
                      type="number"
                      min={1}
                      max={365}
                      value={expiryDays}
                      onValueChange={setExpiryDays}
                    />
                  </Field>
                  <div className="limit-grid">
                    <Field>
                      <FieldLabel>Start hour (UTC, optional)</FieldLabel>
                      <Input
                        name="window-start"
                        type="number"
                        min={0}
                        max={23}
                        value={startHour}
                        onValueChange={setStartHour}
                      />
                    </Field>
                    <Field>
                      <FieldLabel>End hour (UTC, optional)</FieldLabel>
                      <Input
                        name="window-end"
                        type="number"
                        min={0}
                        max={23}
                        value={endHour}
                        onValueChange={setEndHour}
                      />
                    </Field>

                    <Field>
                      <FieldLabel>Tasks at once</FieldLabel>
                      <Input
                        name="max-concurrency"
                        type="number"
                        min={1}
                        value={maxConcurrency}
                        onValueChange={setMaxConcurrency}
                      />
                    </Field>
                    <Field>
                      <FieldLabel>Requests per hour</FieldLabel>
                      <Input
                        name="max-requests-hour"
                        type="number"
                        min={1}
                        value={maxRequestsPerHour}
                        onValueChange={setMaxRequestsPerHour}
                      />
                    </Field>
                    <Field>
                      <FieldLabel>Submissions per day</FieldLabel>
                      <Input
                        name="max-submissions-day"
                        type="number"
                        min={1}
                        value={maxWorkSubmissionsPerDay}
                        onValueChange={setMaxWorkSubmissionsPerDay}
                      />
                    </Field>
                  </div>

                  <div>
                    <Button
                      data-variant="solid"
                      type="button"
                      disabled={busy}
                      onClick={onIssue}
                    >
                      <KeyIcon />
                      Give access
                    </Button>
                  </div>
                </div>
              </Section>

              <section aria-label="Agent limits for a project">
                <h2 className="sr-only">Agent limits for a project</h2>
                <Disclosure
                  icon={<ToolIcon />}
                  title="Agent limits for a project"
                >
                  {ownedProjects.length === 0 ? (
                    <p className="muted">You own no projects.</p>
                  ) : (
                    <div className="form-stack">
                      <Field>
                        <FieldLabel>Project</FieldLabel>
                        <Select
                          items={ownedProjects.map((project) => ({
                            value: project.id,
                            label: project.title,
                          }))}
                          value={
                            controlProjectId === "" ? null : controlProjectId
                          }
                          onValueChange={(next) =>
                            setControlProjectId(next ?? "")
                          }
                        >
                          <SelectTrigger aria-label="Project">
                            <SelectValue placeholder="Select a project" />
                          </SelectTrigger>
                          <SelectContent>
                            {ownedProjects.map((project) => (
                              <SelectItem key={project.id} value={project.id}>
                                {project.title}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </Field>
                      <Field>
                        <Switch
                          checked={suspended}
                          onCheckedChange={(checked) =>
                            setSuspended(checked === true)
                          }
                        >
                          <SwitchThumb />
                        </Switch>
                        <FieldLabel>Pause agent submissions</FieldLabel>
                      </Field>
                      <Field>
                        <FieldLabel>Most open reviews allowed</FieldLabel>
                        <Input
                          name="max-unresolved"
                          type="number"
                          min={1}
                          value={maxUnresolvedReviews}
                          onValueChange={setMaxUnresolvedReviews}
                        />
                      </Field>
                      <Field>
                        <FieldLabel>
                          Wait before trying again (seconds)
                        </FieldLabel>
                        <Input
                          name="retry-after"
                          type="number"
                          min={1}
                          value={retryAfterSeconds}
                          onValueChange={setRetryAfterSeconds}
                        />
                      </Field>
                      <div>
                        <Button
                          data-variant="solid"
                          type="button"
                          disabled={busy}
                          onClick={onApplyControls}
                        >
                          <CheckIcon />
                          Save limits
                        </Button>
                      </div>
                      {controls === null ? null : (
                        <p className="muted">
                          {projectTitle(controls.projectId)}: agent submissions
                          are{" "}
                          {controls.automatedSubmissionsSuspended
                            ? "paused"
                            : "on"}
                          . Open reviews allowed:{" "}
                          {controls.maxUnresolvedReviews}. Seconds to wait
                          before trying again: {controls.retryAfterSeconds}.
                        </p>
                      )}
                    </div>
                  )}
                </Disclosure>
              </section>
            </aside>
          </div>
        </>
      )}
    </>
  );
}
