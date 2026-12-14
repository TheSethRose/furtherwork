"use client";

import { Button } from "@ui-sdk/react/button";
import { Field, FieldLabel } from "@ui-sdk/react/field";
import { Input } from "@ui-sdk/react/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@ui-sdk/react/select";
import type { FormEvent } from "react";
import { useCallback, useEffect, useState } from "react";
import type {
  PreviousOwnerRole,
  ProjectMembersResponse,
  Role,
} from "../account/api";
import {
  addProjectMember,
  errorMessage,
  getProjectMembers,
  removeProjectMember,
  transferOwnership,
} from "../account/api";

const roleItems = [
  { value: "guest", label: "Guest" },
  { value: "member", label: "Member" },
  { value: "reviewer", label: "Reviewer" },
  { value: "owner", label: "Owner" },
  { value: "admin", label: "Admin" },
];

const previousOwnerRoleItems = [
  { value: "member", label: "Member" },
  { value: "reviewer", label: "Reviewer" },
  { value: "remove", label: "Remove" },
];

function isRole(value: string | null): value is Role {
  return (
    value === "guest" ||
    value === "member" ||
    value === "reviewer" ||
    value === "owner" ||
    value === "admin"
  );
}

function isPreviousOwnerRole(value: string | null): value is PreviousOwnerRole {
  return value === "member" || value === "reviewer" || value === "remove";
}

export function MembersView({ projectId }: { projectId: string }) {
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<ProjectMembersResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [memberUsername, setMemberUsername] = useState("");
  const [memberRole, setMemberRole] = useState<Role>("member");
  const [transferUsername, setTransferUsername] = useState("");
  const [previousOwnerRole, setPreviousOwnerRole] =
    useState<PreviousOwnerRole>("member");

  const load = useCallback(async () => {
    const result = await getProjectMembers(projectId);
    setData(result);
  }, [projectId]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await load();
      } catch (loadError) {
        if (!cancelled) setError(errorMessage(loadError));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [load]);

  async function run(action: () => Promise<void>, success: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
      await load();
      setNotice(success);
    } catch (actionError) {
      setError(errorMessage(actionError));
    } finally {
      setBusy(false);
    }
  }

  function onAddMember(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void run(async () => {
      await addProjectMember(projectId, {
        username: memberUsername.trim(),
        role: memberRole,
      });
      setMemberUsername("");
    }, "Member saved.");
  }

  function onRemoveMember(actorId: string) {
    void run(async () => {
      await removeProjectMember(projectId, actorId);
    }, "Member removed.");
  }

  function onTransfer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void run(async () => {
      await transferOwnership(projectId, {
        username: transferUsername.trim(),
        previousOwnerRole,
      });
      setTransferUsername("");
    }, "Ownership transferred.");
  }

  if (loading) {
    return <p>Loading…</p>;
  }

  if (!data) {
    return (
      <>
        {error ? (
          <p className="banner banner-error" role="alert">
            {error}
          </p>
        ) : (
          <p className="muted">Project not found.</p>
        )}
      </>
    );
  }

  const isOwner = data.currentRole === "owner";

  return (
    <>
      <h1>{data.project.title}</h1>
      {error ? (
        <p className="banner banner-error" role="alert">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p className="banner banner-notice" role="status">
          {notice}
        </p>
      ) : null}

      <section className="card" aria-label="Project policy">
        <div className="form-row">
          <span className="badge">{data.project.visibility}</span>
          {data.currentRole ? (
            <span className="badge">{data.currentRole}</span>
          ) : null}
        </div>
        <p>
          <span className="muted">Participation rules: </span>
          {data.project.policy.participationRules || "—"}
        </p>
        <p>
          <span className="muted">Evidence criteria: </span>
          {data.project.policy.evidenceCriteria || "—"}
        </p>
        <p>
          <span className="muted">Minimum independent reviewers: </span>
          {data.project.policy.minIndependentReviewers}
        </p>
        {data.project.policy.permittedTools.length > 0 ? (
          <p>
            <span className="muted">Permitted tools: </span>
            {data.project.policy.permittedTools.join(", ")}
          </p>
        ) : null}
        <p>
          <span className="muted">Human decision required: </span>
          {data.project.policy.requireHumanDecision ? "Yes" : "No"}
        </p>
      </section>

      <section className="card" aria-label="Members">
        <h2>Members</h2>
        {data.members.length === 0 ? (
          <p className="muted">No members.</p>
        ) : (
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">Username</th>
                  <th scope="col">Role</th>
                  <th scope="col">
                    <span className="muted">Action</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.members.map((member) => (
                  <tr key={member.actorId}>
                    <td>
                      {member.displayName}
                      {member.suspended ? (
                        <>
                          {" "}
                          <span className="badge">Suspended</span>
                        </>
                      ) : null}
                    </td>
                    <td>@{member.username}</td>
                    <td>{member.role}</td>
                    <td>
                      {isOwner ? (
                        <Button
                          type="button"
                          disabled={busy}
                          onClick={() => onRemoveMember(member.actorId)}
                        >
                          Remove
                        </Button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {isOwner ? (
        <>
          <section className="card" aria-label="Add or update member">
            <h2>Add or update member</h2>
            <form className="form-stack" onSubmit={onAddMember}>
              <Field>
                <FieldLabel>Username</FieldLabel>
                <Input
                  name="username"
                  required
                  value={memberUsername}
                  onValueChange={setMemberUsername}
                />
              </Field>
              <Field>
                <FieldLabel>Role</FieldLabel>
                <Select
                  items={roleItems}
                  value={memberRole}
                  onValueChange={(value) => {
                    if (isRole(value)) setMemberRole(value);
                  }}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {roleItems.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <div>
                <Button type="submit" disabled={busy}>
                  Save member
                </Button>
              </div>
            </form>
          </section>

          <section className="card" aria-label="Transfer ownership">
            <h2>Transfer ownership</h2>
            <form className="form-stack" onSubmit={onTransfer}>
              <Field>
                <FieldLabel>Target username</FieldLabel>
                <Input
                  name="username"
                  required
                  value={transferUsername}
                  onValueChange={setTransferUsername}
                />
              </Field>
              <Field>
                <FieldLabel>Previous owner role</FieldLabel>
                <Select
                  items={previousOwnerRoleItems}
                  value={previousOwnerRole}
                  onValueChange={(value) => {
                    if (isPreviousOwnerRole(value)) {
                      setPreviousOwnerRole(value);
                    }
                  }}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {previousOwnerRoleItems.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <div>
                <Button type="submit" disabled={busy}>
                  Transfer ownership
                </Button>
              </div>
            </form>
          </section>
        </>
      ) : null}
    </>
  );
}
