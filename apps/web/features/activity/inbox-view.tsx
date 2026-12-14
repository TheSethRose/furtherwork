"use client";

import { Button } from "@ui-sdk/react/button";
import { Field, FieldLabel } from "@ui-sdk/react/field";
import { Switch, SwitchThumb } from "@ui-sdk/react/switch";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { ApiError, errorMessage, formatDateTime } from "../account/api";
import type { InboxNotification, ProjectSubscription } from "./api";
import {
  listInbox,
  listSubscriptions,
  markNotificationRead,
  revisionPath,
  setProjectSubscription,
  shortId,
} from "./api";

/** Title and link for the revision, task, or review a change points at. */
function ChangeTarget({ notification }: { notification: InboxNotification }) {
  const label =
    notification.title ??
    (notification.revisionRef === null
      ? "—"
      : shortId(notification.revisionRef.revisionId));
  if (notification.revisionRef !== null) {
    return (
      <Link
        href={revisionPath(notification.projectId, notification.revisionRef)}
      >
        {label}
      </Link>
    );
  }
  if (notification.taskId !== null) {
    return (
      <Link href={`/work/${encodeURIComponent(notification.taskId)}`}>
        {label}
      </Link>
    );
  }
  if (notification.reviewId !== null) {
    return (
      <Link href={`/reviews/${encodeURIComponent(notification.reviewId)}`}>
        {label}
      </Link>
    );
  }
  return <span>{label}</span>;
}

export function InboxView() {
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [signedOut, setSignedOut] = useState(false);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [notifications, setNotifications] = useState<InboxNotification[]>([]);
  const [subscriptions, setSubscriptions] = useState<ProjectSubscription[]>([]);

  const load = useCallback(async (only: boolean) => {
    const [inbox, subs] = await Promise.all([
      listInbox({ unreadOnly: only, limit: 50 }),
      listSubscriptions(),
    ]);
    setNotifications(inbox.notifications);
    setSubscriptions(subs.subscriptions);
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await load(unreadOnly);
        if (!cancelled) setSignedOut(false);
      } catch (loadError) {
        if (cancelled) return;
        // The inbox is personal, so an anonymous reader is asked to sign in.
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
  }, [unreadOnly, load]);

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

  function onMarkRead(notification: InboxNotification) {
    void run(async () => {
      await markNotificationRead({
        projectId: notification.projectId,
        changeSeq: notification.changeSeq,
      });
      await load(unreadOnly);
    });
  }

  function onToggleMuted(subscription: ProjectSubscription) {
    void run(async () => {
      const next = await setProjectSubscription({
        projectId: subscription.projectId,
        muted: !subscription.muted,
      });
      setSubscriptions((current) =>
        current.map((entry) =>
          entry.projectId === next.projectId
            ? { ...entry, muted: next.muted }
            : entry,
        ),
      );
    });
  }

  const unreadCount = notifications.filter(
    (notification) => notification.readAt === null,
  ).length;

  if (loading) return <p className="muted">Loading…</p>;

  return (
    <>
      <h1>Inbox</h1>
      {error === null ? null : (
        <p className="banner banner-error" role="alert">
          {error}
        </p>
      )}

      {signedOut ? (
        <section className="card" aria-label="Sign in">
          <h2>Sign in to see your inbox</h2>
          <p>
            <Link href="/account">Account</Link>
          </p>
        </section>
      ) : (
        <>
          <section className="card" aria-label="Notifications">
            <div className="row-between">
              <h2>Notifications</h2>
              <span className="muted">
                {unreadCount} unread of {notifications.length}
              </span>
            </div>
            <Field>
              <FieldLabel>Unread only</FieldLabel>
              <Switch
                checked={unreadOnly}
                onCheckedChange={(checked) => {
                  setUnreadOnly(checked === true);
                }}
              >
                <SwitchThumb />
              </Switch>
            </Field>
            {notifications.length === 0 ? (
              <p className="muted">
                {unreadOnly ? "Nothing unread." : "No notifications."}
              </p>
            ) : (
              <div className="table-wrap">
                <table className="data">
                  <thead>
                    <tr>
                      <th scope="col">Project</th>
                      <th scope="col">Change</th>
                      <th scope="col">Subject</th>
                      <th scope="col">Created</th>
                      <th scope="col">Status</th>
                      <th scope="col">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {notifications.map((notification) => (
                      <tr
                        key={`${notification.projectId}/${notification.changeSeq}`}
                      >
                        <td>
                          <Link
                            href={`/projects/${encodeURIComponent(notification.projectId)}`}
                          >
                            {notification.projectTitle}
                          </Link>
                        </td>
                        <td>{notification.type}</td>
                        <td>
                          <ChangeTarget notification={notification} />
                        </td>
                        <td>{formatDateTime(notification.createdAt)}</td>
                        <td>
                          {notification.readAt === null ? (
                            <span className="badge">Unread</span>
                          ) : (
                            "Read"
                          )}
                        </td>
                        <td>
                          <Button
                            type="button"
                            disabled={busy || notification.readAt !== null}
                            aria-label={`Mark read: ${notification.title ?? notification.type}`}
                            onClick={() => onMarkRead(notification)}
                          >
                            Mark read
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="card" aria-label="Project subscriptions">
            <h2>Project subscriptions</h2>
            {subscriptions.length === 0 ? (
              <p className="muted">No project subscriptions.</p>
            ) : (
              <div className="table-wrap">
                <table className="data">
                  <thead>
                    <tr>
                      <th scope="col">Project</th>
                      <th scope="col">Notifications</th>
                      <th scope="col">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {subscriptions.map((subscription) => (
                      <tr key={subscription.projectId}>
                        <td>
                          <Link
                            href={`/projects/${encodeURIComponent(subscription.projectId)}`}
                          >
                            {subscription.projectTitle}
                          </Link>
                        </td>
                        <td>{subscription.muted ? "Muted" : "On"}</td>
                        <td>
                          <Button
                            type="button"
                            disabled={busy}
                            aria-label={`${subscription.muted ? "Unmute" : "Mute"}: ${subscription.projectTitle}`}
                            onClick={() => onToggleMuted(subscription)}
                          >
                            {subscription.muted ? "Unmute" : "Mute"}
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </>
  );
}
