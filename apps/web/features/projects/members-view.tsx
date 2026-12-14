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
import { StatusBadge, VisibilityBadge } from "../../components/badges";
import { EmptyState } from "../../components/empty-state";
import { IconButton } from "../../components/icon-button";
import {
  PauseIcon,
  PlusIcon,
  ReviewsIcon,
  ShieldIcon,
  TransferIcon,
  TrashIcon,
  UsersIcon,
} from "../../components/icons";
import { MetaRow } from "../../components/meta";
import { PageHeader } from "../../components/page-header";
import { Person } from "../../components/person";
import { Section } from "../../components/section";
import { StatRow, StatTile } from "../../components/stats";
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
import {
  FormPanel,
  hasSideColumn,
  ProjectIcon,
  ProjectPolicySection,
  RoleBadge,
} from "./project-parts";
import "../records/views-a.css";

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
  { value: "remove", label: "Leave the project" },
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
          <EmptyState>Project not found.</EmptyState>
        )}
      </>
    );
  }

  const isOwner = data.currentRole === "owner";
  const withRole = (role: Role) =>
    data.members.filter((member) => member.role === role).length;
  const suspended = data.members.filter((member) => member.suspended).length;

  return (
    <>
      <PageHeader
        breadcrumbs={[
          { label: "Projects", href: "/projects" },
          {
            label: "Project home",
            href: `/projects/${encodeURIComponent(projectId)}`,
          },
        ]}
        icon={<ProjectIcon size={40} />}
        meta={
          <MetaRow>
            <VisibilityBadge visibility={data.project.visibility} />
            {data.currentRole ? <RoleBadge role={data.currentRole} /> : null}
          </MetaRow>
        }
        title={data.project.title}
      />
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

      <StatRow>
        <StatTile
          icon={<UsersIcon />}
          label="Members"
          tone="info"
          value={data.members.length}
        />
        <StatTile
          icon={<ShieldIcon />}
          label="Owners"
          value={withRole("owner")}
        />
        <StatTile
          icon={<ReviewsIcon />}
          label="Reviewers"
          value={withRole("reviewer")}
        />
        {suspended > 0 ? (
          <StatTile
            icon={<PauseIcon />}
            label="Suspended"
            tone="danger"
            value={suspended}
          />
        ) : null}
      </StatRow>

      <div className="split record-split">
        <Section
          count={data.members.length}
          icon={<UsersIcon />}
          label="Members"
          title="Members"
        >
          {data.members.length === 0 ? (
            <EmptyState icon={<UsersIcon />}>No members.</EmptyState>
          ) : (
            <div className="table-wrap">
              <table className="data member-table">
                <thead>
                  <tr>
                    <th scope="col">Name</th>
                    <th scope="col">Username</th>
                    <th scope="col" className="member-role">
                      Role
                    </th>
                    <th scope="col">
                      <span className="muted">Action</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {data.members.map((member) => (
                    <tr key={member.actorId}>
                      <td>
                        <span className="member-name">
                          <Person name={member.displayName} size={28} />
                          {member.suspended ? (
                            <StatusBadge icon="pause" tone="danger">
                              Suspended
                            </StatusBadge>
                          ) : null}
                        </span>
                        <span className="member-role-narrow">
                          <RoleBadge role={member.role} />
                        </span>
                      </td>
                      <td className="muted">@{member.username}</td>
                      <td className="member-role">
                        <RoleBadge role={member.role} />
                      </td>
                      <td>
                        {isOwner ? (
                          <IconButton
                            disabled={busy}
                            label="Remove"
                            onClick={() => onRemoveMember(member.actorId)}
                            tone="danger"
                          >
                            <TrashIcon />
                          </IconButton>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Section>

        <aside className="aside-panel">
          {isOwner ? (
            <>
              <FormPanel
                defaultOpen={hasSideColumn()}
                icon={<PlusIcon />}
                title="Add or update member"
              >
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
                    <Button data-variant="solid" type="submit" disabled={busy}>
                      Save member
                    </Button>
                  </div>
                </form>
              </FormPanel>

              <FormPanel icon={<TransferIcon />} title="Transfer ownership">
                <form className="form-stack" onSubmit={onTransfer}>
                  <Field>
                    <FieldLabel>New owner's username</FieldLabel>
                    <Input
                      name="username"
                      required
                      value={transferUsername}
                      onValueChange={setTransferUsername}
                    />
                  </Field>
                  <Field>
                    <FieldLabel>Your role after the transfer</FieldLabel>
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
                    <Button data-variant="solid" type="submit" disabled={busy}>
                      Transfer ownership
                    </Button>
                  </div>
                </form>
              </FormPanel>
            </>
          ) : null}
          <ProjectPolicySection policy={data.project.policy} />
        </aside>
      </div>
    </>
  );
}
