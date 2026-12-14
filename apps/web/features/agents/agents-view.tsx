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
  ApiError,
  errorMessage,
  formatDateTime,
  listProjects,
  type VisibleProject,
} from "../account/api";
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
        setError("Set both window hours or neither.");
        return;
      }
      if (start !== null && end !== null) {
        if (start === end) {
          setError("The window hours must differ.");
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

  return (
    <>
      <h1>Agents</h1>
      {error === null ? null : (
        <p className="banner banner-error" role="alert">
          {error}
        </p>
      )}

      {signedOut ? (
        <section className="card" aria-label="Sign in">
          <h2>Sign in to manage agents</h2>
          <p>
            <Link href="/account">Account</Link>
          </p>
        </section>
      ) : (
        <>
          {issued === null ? null : (
            <section
              className="card"
              aria-label="New agent credential"
              role="status"
            >
              <div className="row-between">
                <h2>New credential</h2>
                <Button type="button" onClick={() => setIssued(null)}>
                  Dismiss
                </Button>
              </div>
              <p className="muted">
                Shown once. Only a hash is stored, so copy it now.
              </p>
              <div className="codes-block">
                <pre>{issued.token}</pre>
              </div>
              <p className="muted">
                Prefix {issued.tokenPrefix} · Grant {shortId(issued.grantId)} ·
                Expires {formatDateTime(issued.expiresAt)}
              </p>
            </section>
          )}

          <section className="card" aria-label="Register an agent">
            <h2>Register an agent</h2>
            <Field>
              <FieldLabel>Display name</FieldLabel>
              <Input
                name="agent-name"
                value={agentName}
                onValueChange={setAgentName}
                placeholder="Research runner"
              />
            </Field>
            <div>
              <Button type="button" disabled={busy} onClick={onRegister}>
                Register
              </Button>
            </div>
          </section>

          <section className="card" aria-label="Agents and grants">
            <h2>Agents and grants</h2>
            {agents.length === 0 ? (
              <p className="muted">No agents yet.</p>
            ) : (
              agents.map((agent) => (
                <div key={agent.agentId} className="stack">
                  <div className="row-between">
                    <h3>
                      {agent.displayName}{" "}
                      {agent.suspended ? (
                        <span className="badge">Suspended</span>
                      ) : null}
                    </h3>
                    <span className="muted">{shortId(agent.agentId)}</span>
                    <Button
                      type="button"
                      disabled={busy || agent.grants.length === 0}
                      onClick={() => onRevokeAll(agent)}
                    >
                      Revoke all
                    </Button>
                  </div>
                  {agent.grants.length === 0 ? (
                    <p className="muted">No grants.</p>
                  ) : (
                    <div className="table-wrap">
                      <table className="data">
                        <thead>
                          <tr>
                            <th scope="col">Project</th>
                            <th scope="col">Actions</th>
                            <th scope="col">Expires</th>
                            <th scope="col">State</th>
                            <th scope="col">Tokens</th>
                            <th scope="col">Controls</th>
                          </tr>
                        </thead>
                        <tbody>
                          {agent.grants.map((grant) => {
                            const state = grantState(grant);
                            const live =
                              state === "active" || state === "paused";
                            return (
                              <tr key={grant.grantId}>
                                <td>{projectTitle(grant.projectId)}</td>
                                <td>
                                  {grant.actions.map(actionLabel).join(", ")}
                                </td>
                                <td>{formatDateTime(grant.expiresAt)}</td>
                                <td>
                                  {state === "active" ? (
                                    "Active"
                                  ) : (
                                    <span className="badge">
                                      {state[0]?.toUpperCase()}
                                      {state.slice(1)}
                                    </span>
                                  )}
                                </td>
                                <td>
                                  {grant.activeCredentials.length === 0 ? (
                                    <span className="muted">None</span>
                                  ) : (
                                    grant.activeCredentials
                                      .map(
                                        (credential) => credential.tokenPrefix,
                                      )
                                      .join(", ")
                                  )}
                                </td>
                                <td>
                                  <div className="attachment-row">
                                    <Button
                                      type="button"
                                      disabled={busy || !live}
                                      aria-label={`${grant.pausedAt === null ? "Pause" : "Resume"} grant: ${projectTitle(grant.projectId)}`}
                                      onClick={() => onTogglePaused(grant)}
                                    >
                                      {grant.pausedAt === null
                                        ? "Pause"
                                        : "Resume"}
                                    </Button>
                                    <Button
                                      type="button"
                                      disabled={busy || !live}
                                      aria-label={`Rotate credential: ${projectTitle(grant.projectId)}`}
                                      onClick={() => onRotate(grant)}
                                    >
                                      Rotate
                                    </Button>
                                    <Button
                                      type="button"
                                      disabled={busy || state === "revoked"}
                                      aria-label={`Revoke grant: ${projectTitle(grant.projectId)}`}
                                      onClick={() => onRevoke(grant)}
                                    >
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
          </section>

          <section className="card" aria-label="Issue a grant">
            <h2>Issue a grant</h2>
            <div className="form-row">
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
            </div>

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

            <div className="form-row">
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
              <Field>
                <FieldLabel>Window start hour (UTC, optional)</FieldLabel>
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
                <FieldLabel>Window end hour (UTC, optional)</FieldLabel>
                <Input
                  name="window-end"
                  type="number"
                  min={0}
                  max={23}
                  value={endHour}
                  onValueChange={setEndHour}
                />
              </Field>
            </div>

            <div className="form-row">
              <Field>
                <FieldLabel>Concurrency slots</FieldLabel>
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
              <Button type="button" disabled={busy} onClick={onIssue}>
                Issue grant
              </Button>
            </div>
          </section>

          <section className="card" aria-label="Project automation controls">
            <h2>Project automation controls</h2>
            {ownedProjects.length === 0 ? (
              <p className="muted">You own no projects.</p>
            ) : (
              <>
                <Field>
                  <FieldLabel>Project</FieldLabel>
                  <Select
                    items={ownedProjects.map((project) => ({
                      value: project.id,
                      label: project.title,
                    }))}
                    value={controlProjectId === "" ? null : controlProjectId}
                    onValueChange={(next) => setControlProjectId(next ?? "")}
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
                  <FieldLabel>Suspend automated submissions</FieldLabel>
                </Field>
                <div className="form-row">
                  <Field>
                    <FieldLabel>Max unresolved reviews</FieldLabel>
                    <Input
                      name="max-unresolved"
                      type="number"
                      min={1}
                      value={maxUnresolvedReviews}
                      onValueChange={setMaxUnresolvedReviews}
                    />
                  </Field>
                  <Field>
                    <FieldLabel>Retry after (seconds)</FieldLabel>
                    <Input
                      name="retry-after"
                      type="number"
                      min={1}
                      value={retryAfterSeconds}
                      onValueChange={setRetryAfterSeconds}
                    />
                  </Field>
                </div>
                <div>
                  <Button
                    type="button"
                    disabled={busy}
                    onClick={onApplyControls}
                  >
                    Apply controls
                  </Button>
                </div>
                {controls === null ? null : (
                  <p className="muted">
                    {projectTitle(controls.projectId)}: submissions{" "}
                    {controls.automatedSubmissionsSuspended
                      ? "suspended"
                      : "open"}{" "}
                    · max unresolved {controls.maxUnresolvedReviews} · retry
                    after {controls.retryAfterSeconds}s
                  </p>
                )}
              </>
            )}
          </section>

          {boundary === null ? null : (
            <section className="card" aria-label="Enforcement boundary">
              <h2>Enforcement boundary</h2>
              <div className="form-row">
                <div>
                  <h3>Enforced by this server</h3>
                  <ul className="plain-list">
                    {boundary.serverEnforced.map((key) => (
                      <li key={key}>{boundaryLabel(key)}</li>
                    ))}
                  </ul>
                </div>
                <div>
                  <h3>Owned by your runner</h3>
                  <ul className="plain-list">
                    {boundary.ownerRunnerOwned.map((key) => (
                      <li key={key}>{boundaryLabel(key)}</li>
                    ))}
                  </ul>
                </div>
              </div>
            </section>
          )}
        </>
      )}
    </>
  );
}
