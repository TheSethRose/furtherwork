"use client";

import { Button } from "@ui-sdk/react/button";
import { Field, FieldLabel } from "@ui-sdk/react/field";
import { Input } from "@ui-sdk/react/input";
import {
  Tabs,
  TabsList,
  TabsPanel,
  TabsTab,
  TabsTabIcon,
} from "@ui-sdk/react/tabs";
import type { FormEvent } from "react";
import { useCallback, useEffect, useState } from "react";
import {
  StatusBadge,
  type StatusIcon,
  type StatusTone,
} from "../../components/badges";
import { DateTime } from "../../components/date-time";
import { EmptyState } from "../../components/empty-state";
import {
  AccountIcon,
  ClockIcon,
  KeyIcon,
  PlusIcon,
  UsersIcon,
  XIcon,
} from "../../components/icons";
import { Avatar } from "../../components/person";
import { Section } from "../../components/section";
import { StatRow, StatTile } from "../../components/stats";
import "../agents/admin.css";
import type { Account, Invitation, Session } from "./api";
import {
  createInvitation,
  errorMessage,
  generateRecoveryCodes,
  getMe,
  getSessions,
  listInvitations,
  recover,
  register,
  revokeInvitation,
  revokeSession,
  signIn,
  signOut,
} from "./api";

type AuthTab = "sign-in" | "register" | "recover";

function invitationStatus(invitation: Invitation): string {
  if (invitation.consumedAt) return "used";
  if (invitation.revokedAt) return "revoked";
  return "pending";
}

const INVITATION_BADGES: Record<
  string,
  { tone: StatusTone; icon: StatusIcon }
> = {
  pending: { tone: "info", icon: "clock" },
  used: { tone: "success", icon: "check" },
  revoked: { tone: "danger", icon: "x" },
};

function CodesBlock({ codes }: { codes: string[] }) {
  return (
    <div className="codes-block">
      <pre>{codes.join("\n")}</pre>
    </div>
  );
}

export function AccountView() {
  const [loading, setLoading] = useState(true);
  const [account, setAccount] = useState<Account | null>(null);
  const [tab, setTab] = useState<AuthTab>("sign-in");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [signInUsername, setSignInUsername] = useState("");
  const [signInPassword, setSignInPassword] = useState("");
  const [signInLabel, setSignInLabel] = useState("");

  const [inviteToken, setInviteToken] = useState("");
  const [registerUsername, setRegisterUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [registerPassword, setRegisterPassword] = useState("");

  const [recoverUsername, setRecoverUsername] = useState("");
  const [recoveryToken, setRecoveryToken] = useState("");
  const [newPassword, setNewPassword] = useState("");

  const [sessions, setSessions] = useState<Session[]>([]);
  const [currentSessionId, setCurrentSessionId] = useState("");
  const [newRecoveryCodes, setNewRecoveryCodes] = useState<string[] | null>(
    null,
  );
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [inviteNote, setInviteNote] = useState("");
  const [newInviteToken, setNewInviteToken] = useState<string | null>(null);

  const loadSessions = useCallback(async () => {
    const result = await getSessions();
    setSessions(result.sessions);
    setCurrentSessionId(result.currentSessionId);
  }, []);

  const loadInvitations = useCallback(async () => {
    const result = await listInvitations();
    setInvitations(result.invitations);
  }, []);

  const loadMe = useCallback(async () => {
    const result = await getMe();
    setAccount(result.account);
    if (result.account) {
      await loadSessions();
      if (result.account.isAdmin) {
        await loadInvitations();
      }
    } else {
      setSessions([]);
      setCurrentSessionId("");
      setInvitations([]);
    }
  }, [loadInvitations, loadSessions]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await loadMe();
      } catch (loadError) {
        if (!cancelled) setError(errorMessage(loadError));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [loadMe]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
    } catch (actionError) {
      setError(errorMessage(actionError));
    } finally {
      setBusy(false);
    }
  }

  function onSignIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void run(async () => {
      const label = signInLabel.trim();
      const result = await signIn({
        username: signInUsername.trim(),
        password: signInPassword,
        ...(label ? { label } : {}),
      });
      setAccount(result.account);
      setSignInPassword("");
      await loadMe();
    });
  }

  function onRegister(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void run(async () => {
      const result = await register({
        inviteToken: inviteToken.trim(),
        username: registerUsername.trim(),
        displayName: displayName.trim(),
        password: registerPassword,
      });
      setAccount(result.account);
      setNewRecoveryCodes(result.recoveryCodes);
      setRegisterPassword("");
      setInviteToken("");
      await loadMe();
    });
  }

  function onRecover(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void run(async () => {
      await recover({
        username: recoverUsername.trim(),
        recoveryToken: recoveryToken.trim(),
        newPassword,
      });
      setNewPassword("");
      setRecoveryToken("");
      setTab("sign-in");
      setNotice("Password reset. Sign in with your new password.");
    });
  }

  function onSignOut() {
    void run(async () => {
      await signOut();
      setAccount(null);
      setSessions([]);
      setCurrentSessionId("");
      setInvitations([]);
      setNewRecoveryCodes(null);
      setNewInviteToken(null);
    });
  }

  function onRevokeSession(sessionId: string) {
    void run(async () => {
      await revokeSession(sessionId);
      await loadMe();
    });
  }

  function onRevokeAllSessions() {
    void run(async () => {
      await revokeSession("all");
      setAccount(null);
      setSessions([]);
      setCurrentSessionId("");
      setInvitations([]);
    });
  }

  function onGenerateCodes() {
    void run(async () => {
      const result = await generateRecoveryCodes();
      setNewRecoveryCodes(result.recoveryCodes);
    });
  }

  function onCreateInvitation(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void run(async () => {
      const note = inviteNote.trim();
      const result = await createInvitation(note ? { note } : {});
      setNewInviteToken(result.token);
      setInviteNote("");
      await loadInvitations();
    });
  }

  function onRevokeInvitation(invitationId: string) {
    void run(async () => {
      await revokeInvitation(invitationId);
      await loadInvitations();
    });
  }

  if (loading) {
    return <p>Loading…</p>;
  }

  const pendingInvitations = invitations.filter(
    (invitation) => invitationStatus(invitation) === "pending",
  ).length;

  return (
    <>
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

      {!account ? (
        <Tabs
          value={tab}
          onValueChange={(value) => {
            if (
              value === "sign-in" ||
              value === "register" ||
              value === "recover"
            ) {
              setTab(value);
            }
          }}
        >
          <TabsList aria-label="Account">
            <TabsTab value="sign-in">
              <TabsTabIcon>
                <AccountIcon size={14} />
              </TabsTabIcon>
              Sign in
            </TabsTab>
            <TabsTab value="register">
              <TabsTabIcon>
                <PlusIcon size={14} />
              </TabsTabIcon>
              Register
            </TabsTab>
            <TabsTab value="recover">
              <TabsTabIcon>
                <KeyIcon size={14} />
              </TabsTabIcon>
              Reset password
            </TabsTab>
          </TabsList>

          <TabsPanel value="sign-in">
            <form className="form-stack" onSubmit={onSignIn}>
              <Field>
                <FieldLabel>Username</FieldLabel>
                <Input
                  name="username"
                  autoComplete="username"
                  required
                  value={signInUsername}
                  onValueChange={setSignInUsername}
                />
              </Field>
              <Field>
                <FieldLabel>Password</FieldLabel>
                <Input
                  name="password"
                  type="password"
                  autoComplete="current-password"
                  required
                  value={signInPassword}
                  onValueChange={setSignInPassword}
                />
              </Field>
              <Field>
                <FieldLabel>Name this device (optional)</FieldLabel>
                <Input
                  name="label"
                  value={signInLabel}
                  onValueChange={setSignInLabel}
                />
              </Field>
              <div>
                <Button data-variant="solid" type="submit" disabled={busy}>
                  Sign in
                </Button>
              </div>
            </form>
          </TabsPanel>

          <TabsPanel value="register">
            <form className="form-stack" onSubmit={onRegister}>
              <Field>
                <FieldLabel>Invitation token</FieldLabel>
                <Input
                  name="inviteToken"
                  required
                  value={inviteToken}
                  onValueChange={setInviteToken}
                />
              </Field>
              <Field>
                <FieldLabel>Username</FieldLabel>
                <Input
                  name="username"
                  autoComplete="username"
                  required
                  value={registerUsername}
                  onValueChange={setRegisterUsername}
                />
              </Field>
              <Field>
                <FieldLabel>Display name</FieldLabel>
                <Input
                  name="displayName"
                  autoComplete="name"
                  required
                  value={displayName}
                  onValueChange={setDisplayName}
                />
              </Field>
              <Field>
                <FieldLabel>Password</FieldLabel>
                <Input
                  name="password"
                  type="password"
                  autoComplete="new-password"
                  required
                  value={registerPassword}
                  onValueChange={setRegisterPassword}
                />
              </Field>
              <div>
                <Button data-variant="solid" type="submit" disabled={busy}>
                  Register
                </Button>
              </div>
            </form>
          </TabsPanel>

          <TabsPanel value="recover">
            <form className="form-stack" onSubmit={onRecover}>
              <Field>
                <FieldLabel>Username</FieldLabel>
                <Input
                  name="username"
                  autoComplete="username"
                  required
                  value={recoverUsername}
                  onValueChange={setRecoverUsername}
                />
              </Field>
              <Field>
                <FieldLabel>Recovery code or reset token</FieldLabel>
                <Input
                  name="recoveryToken"
                  required
                  value={recoveryToken}
                  onValueChange={setRecoveryToken}
                />
              </Field>
              <Field>
                <FieldLabel>New password</FieldLabel>
                <Input
                  name="newPassword"
                  type="password"
                  autoComplete="new-password"
                  required
                  value={newPassword}
                  onValueChange={setNewPassword}
                />
              </Field>
              <div>
                <Button data-variant="solid" type="submit" disabled={busy}>
                  Reset password
                </Button>
              </div>
            </form>
          </TabsPanel>
        </Tabs>
      ) : (
        <>
          <section aria-label="Account summary" className="account-id">
            <Avatar name={account.displayName} size={40} />
            <div className="account-id-text">
              <h2>{account.displayName}</h2>
              <p className="muted">
                @{account.username}
                {account.isAdmin ? (
                  <>
                    {" "}
                    <StatusBadge tone="info">Admin</StatusBadge>
                  </>
                ) : null}
              </p>
            </div>
            <span className="account-id-end">
              <Button type="button" disabled={busy} onClick={onSignOut}>
                Sign out
              </Button>
            </span>
          </section>

          <StatRow>
            <StatTile
              icon={<ClockIcon />}
              label="Active sessions"
              value={sessions.length}
            />
            {account.isAdmin ? (
              <>
                <StatTile
                  icon={<UsersIcon />}
                  label="Pending invitations"
                  tone="info"
                  value={pendingInvitations}
                />
                <StatTile
                  icon={<KeyIcon />}
                  label="Invitations"
                  value={invitations.length}
                />
              </>
            ) : null}
          </StatRow>

          <div className="split">
            <div className="flow">
              <Section
                actions={
                  <Button
                    data-variant="destructive"
                    type="button"
                    disabled={busy}
                    onClick={onRevokeAllSessions}
                  >
                    <XIcon />
                    Revoke all sessions
                  </Button>
                }
                count={sessions.length}
                icon={<ClockIcon />}
                label="Active sessions"
                title="Active sessions"
              >
                {sessions.length === 0 ? (
                  <EmptyState icon={<ClockIcon />}>
                    No active sessions.
                  </EmptyState>
                ) : (
                  <div className="table-wrap">
                    <table className="data">
                      <thead>
                        <tr>
                          <th scope="col">Device</th>
                          <th scope="col">Created</th>
                          <th scope="col">Last seen</th>
                          <th scope="col">Expires</th>
                          <th scope="col">
                            <span className="muted">Action</span>
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {sessions.map((session) => (
                          <tr key={session.id}>
                            <td>
                              {session.label ?? "—"}
                              {session.id === currentSessionId ? (
                                <>
                                  {" "}
                                  <StatusBadge icon="check" tone="success">
                                    (Current)
                                  </StatusBadge>
                                </>
                              ) : null}
                            </td>
                            <td>
                              <DateTime value={session.createdAt} />
                            </td>
                            <td>
                              <DateTime value={session.lastSeenAt} />
                            </td>
                            <td>
                              <DateTime value={session.expiresAt} />
                            </td>
                            <td>
                              <Button
                                data-variant="destructive"
                                type="button"
                                disabled={busy}
                                onClick={() => onRevokeSession(session.id)}
                              >
                                <XIcon />
                                Revoke
                              </Button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </Section>

              {account.isAdmin ? (
                <Section
                  count={invitations.length}
                  icon={<UsersIcon />}
                  label="Invitations"
                  title="Invitations"
                >
                  <form onSubmit={onCreateInvitation}>
                    <div className="filter-bar">
                      <Field>
                        <FieldLabel>Note (optional)</FieldLabel>
                        <Input
                          name="note"
                          value={inviteNote}
                          onValueChange={setInviteNote}
                        />
                      </Field>
                      <div className="filter-actions">
                        <Button
                          data-variant="solid"
                          type="submit"
                          disabled={busy}
                        >
                          <PlusIcon />
                          Create invitation
                        </Button>
                      </div>
                    </div>
                  </form>
                  {newInviteToken ? (
                    <div className="stack">
                      <p>Invitation token (shown once):</p>
                      <CodesBlock codes={[newInviteToken]} />
                    </div>
                  ) : null}
                  {invitations.length === 0 ? (
                    <EmptyState icon={<UsersIcon />}>
                      No invitations.
                    </EmptyState>
                  ) : (
                    <div className="table-wrap">
                      <table className="data">
                        <thead>
                          <tr>
                            <th scope="col">Status</th>
                            <th scope="col">Note</th>
                            <th scope="col">Created</th>
                            <th scope="col">Expires</th>
                            <th scope="col">
                              <span className="muted">Action</span>
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          {invitations.map((invitation) => {
                            const status = invitationStatus(invitation);
                            const badge = INVITATION_BADGES[status];
                            return (
                              <tr key={invitation.id}>
                                <td>
                                  {badge === undefined ? (
                                    <StatusBadge>{status}</StatusBadge>
                                  ) : (
                                    <StatusBadge
                                      icon={badge.icon}
                                      tone={badge.tone}
                                    >
                                      {status}
                                    </StatusBadge>
                                  )}
                                </td>
                                <td>{invitation.note ?? "—"}</td>
                                <td>
                                  <DateTime value={invitation.createdAt} />
                                </td>
                                <td>
                                  <DateTime value={invitation.expiresAt} />
                                </td>
                                <td>
                                  {status === "pending" ? (
                                    <Button
                                      data-variant="destructive"
                                      type="button"
                                      disabled={busy}
                                      onClick={() =>
                                        onRevokeInvitation(invitation.id)
                                      }
                                    >
                                      <XIcon />
                                      Revoke
                                    </Button>
                                  ) : null}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </Section>
              ) : null}
            </div>

            <aside aria-label="Security" className="aside-panel">
              <Section
                icon={<KeyIcon />}
                label="Recovery codes"
                title="Recovery codes"
              >
                {newRecoveryCodes ? (
                  <>
                    <p>Save these now. They are shown only once.</p>
                    <CodesBlock codes={newRecoveryCodes} />
                    <div>
                      <Button
                        type="button"
                        onClick={() => setNewRecoveryCodes(null)}
                      >
                        Dismiss
                      </Button>
                    </div>
                  </>
                ) : null}
                <div>
                  <Button
                    type="button"
                    disabled={busy}
                    onClick={onGenerateCodes}
                  >
                    <KeyIcon />
                    Generate new codes
                  </Button>
                </div>
              </Section>
            </aside>
          </div>
        </>
      )}
    </>
  );
}
