"use client";

import { Button } from "@ui-sdk/react/button";
import { Field, FieldLabel } from "@ui-sdk/react/field";
import { Input } from "@ui-sdk/react/input";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";
import type { FormEvent } from "react";
import { useCallback, useEffect, useState } from "react";
import type { Account, Invitation, Session } from "./api";
import {
  createInvitation,
  errorMessage,
  formatDateTime,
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
  if (invitation.consumedAt) return "consumed";
  if (invitation.revokedAt) return "revoked";
  return "pending";
}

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
            <TabsTab value="sign-in">Sign in</TabsTab>
            <TabsTab value="register">Register</TabsTab>
            <TabsTab value="recover">Recover</TabsTab>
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
                <FieldLabel>Session label (optional)</FieldLabel>
                <Input
                  name="label"
                  value={signInLabel}
                  onValueChange={setSignInLabel}
                />
              </Field>
              <div>
                <Button type="submit" disabled={busy}>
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
                <Button type="submit" disabled={busy}>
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
                <Button type="submit" disabled={busy}>
                  Reset password
                </Button>
              </div>
            </form>
          </TabsPanel>
        </Tabs>
      ) : (
        <>
          <section className="card" aria-label="Account summary">
            <div className="row-between">
              <div>
                <h2>{account.displayName}</h2>
                <p className="muted">
                  @{account.username}
                  {account.isAdmin ? (
                    <>
                      {" "}
                      <span className="badge">Admin</span>
                    </>
                  ) : null}
                </p>
              </div>
              <Button type="button" disabled={busy} onClick={onSignOut}>
                Sign out
              </Button>
            </div>
          </section>

          {newRecoveryCodes ? (
            <section className="card" aria-label="Recovery codes">
              <h2>Recovery codes</h2>
              <p>Save these now. They are shown only once.</p>
              <CodesBlock codes={newRecoveryCodes} />
              <div>
                <Button type="button" onClick={() => setNewRecoveryCodes(null)}>
                  Dismiss
                </Button>
              </div>
            </section>
          ) : null}

          <section className="card" aria-label="Active sessions">
            <div className="row-between">
              <h2>Active sessions</h2>
              <Button
                type="button"
                disabled={busy}
                onClick={onRevokeAllSessions}
              >
                Revoke all sessions
              </Button>
            </div>
            {sessions.length === 0 ? (
              <p className="muted">No active sessions.</p>
            ) : (
              <div className="table-wrap">
                <table className="data">
                  <thead>
                    <tr>
                      <th scope="col">Label</th>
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
                              <span className="badge">(Current)</span>
                            </>
                          ) : null}
                        </td>
                        <td>{formatDateTime(session.createdAt)}</td>
                        <td>{formatDateTime(session.lastSeenAt)}</td>
                        <td>{formatDateTime(session.expiresAt)}</td>
                        <td>
                          <Button
                            type="button"
                            disabled={busy}
                            onClick={() => onRevokeSession(session.id)}
                          >
                            Revoke
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="card" aria-label="Recovery codes">
            <h2>Recovery codes</h2>
            <div>
              <Button type="button" disabled={busy} onClick={onGenerateCodes}>
                Generate new codes
              </Button>
            </div>
            {newRecoveryCodes ? <CodesBlock codes={newRecoveryCodes} /> : null}
          </section>

          {account.isAdmin ? (
            <section className="card" aria-label="Invitations">
              <h2>Invitations</h2>
              <form className="form-stack" onSubmit={onCreateInvitation}>
                <Field>
                  <FieldLabel>Note (optional)</FieldLabel>
                  <Input
                    name="note"
                    value={inviteNote}
                    onValueChange={setInviteNote}
                  />
                </Field>
                <div>
                  <Button type="submit" disabled={busy}>
                    Create invitation
                  </Button>
                </div>
              </form>
              {newInviteToken ? (
                <div className="stack">
                  <p>Invitation token (shown once):</p>
                  <CodesBlock codes={[newInviteToken]} />
                </div>
              ) : null}
              {invitations.length === 0 ? (
                <p className="muted">No invitations.</p>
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
                        return (
                          <tr key={invitation.id}>
                            <td>
                              <span className="badge">{status}</span>
                            </td>
                            <td>{invitation.note ?? "—"}</td>
                            <td>{formatDateTime(invitation.createdAt)}</td>
                            <td>{formatDateTime(invitation.expiresAt)}</td>
                            <td>
                              {status === "pending" ? (
                                <Button
                                  type="button"
                                  disabled={busy}
                                  onClick={() =>
                                    onRevokeInvitation(invitation.id)
                                  }
                                >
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
            </section>
          ) : null}
        </>
      )}
    </>
  );
}
