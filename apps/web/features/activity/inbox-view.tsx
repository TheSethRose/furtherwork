"use client";

import { Button } from "@ui-sdk/react/button";
import { Field, FieldLabel } from "@ui-sdk/react/field";
import { Switch, SwitchThumb } from "@ui-sdk/react/switch";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { StatusBadge } from "../../components/badges";
import { DateTime } from "../../components/date-time";
import { EmptyState } from "../../components/empty-state";
import {
  AccountIcon,
  AlertIcon,
  ClockIcon,
  HistoryIcon,
  InboxIcon,
  ProjectsIcon,
  ReviewsIcon,
  TagIcon,
  WorkIcon,
} from "../../components/icons";
import { MetaItem, MetaRow } from "../../components/meta";
import { PageHeader } from "../../components/page-header";
import { Section } from "../../components/section";
import { StatRow, StatTile } from "../../components/stats";
import { ApiError, errorMessage } from "../account/api";
import "../work/work.css";
import type { InboxNotification, ProjectSubscription } from "./api";
import {
  changeLabel,
  listInbox,
  listSubscriptions,
  markNotificationRead,
  revisionPath,
  setProjectSubscription,
  shortId,
} from "./api";

/** The tile at the start of a notification row, by what it points at. */
function NotificationIcon({
  notification,
}: {
  notification: InboxNotification;
}) {
  const Glyph =
    notification.revisionRef !== null
      ? HistoryIcon
      : notification.taskId !== null
        ? WorkIcon
        : notification.reviewId !== null
          ? ReviewsIcon
          : InboxIcon;
  return (
    <span
      className="work-state-icon"
      data-tone={notification.readAt === null ? "info" : "neutral"}
    >
      <Glyph size={16} />
    </span>
  );
}

function targetLabel(notification: InboxNotification): string {
  if (notification.title !== null) return notification.title;
  if (notification.revisionRef !== null) {
    return `Version ${shortId(notification.revisionRef.revisionId)}`;
  }
  if (notification.taskId !== null) {
    return `Task ${shortId(notification.taskId)}`;
  }
  if (notification.reviewId !== null) {
    return `Review ${shortId(notification.reviewId)}`;
  }
  return notification.projectTitle;
}

/** Title and link for the revision, task, or review a change points at. */
function ChangeTarget({ notification }: { notification: InboxNotification }) {
  const label = targetLabel(notification);
  if (notification.revisionRef !== null) {
    return (
      <Link
        className="item-title"
        href={revisionPath(notification.projectId, notification.revisionRef)}
      >
        {label}
      </Link>
    );
  }
  if (notification.taskId !== null) {
    return (
      <Link
        className="item-title"
        href={`/work/${encodeURIComponent(notification.taskId)}`}
      >
        {label}
      </Link>
    );
  }
  if (notification.reviewId !== null) {
    return (
      <Link
        className="item-title"
        href={`/reviews/${encodeURIComponent(notification.reviewId)}`}
      >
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
      <PageHeader
        icon={
          <span className="work-state-icon" data-size="40" data-tone="info">
            <InboxIcon size={22} />
          </span>
        }
        title="Inbox"
      />
      {error === null ? null : (
        <p className="banner banner-error" role="alert">
          {error}
        </p>
      )}

      {signedOut ? (
        <Section
          icon={<AccountIcon />}
          label="Sign in"
          title="Sign in to see your inbox"
        >
          <p>
            <Link href="/account">Account</Link>
          </p>
        </Section>
      ) : (
        <>
          <StatRow>
            <StatTile
              icon={<AlertIcon size={16} />}
              label="Unread"
              tone="warning"
              value={unreadCount}
            />
            <StatTile
              icon={<InboxIcon size={16} />}
              label="Notifications"
              tone="info"
              value={notifications.length}
            />
            <StatTile
              icon={<ProjectsIcon size={16} />}
              label="Project notifications"
              value={subscriptions.length}
            />
          </StatRow>

          <div className="split">
            <div className="flow">
              <Section
                actions={
                  <>
                    <span className="muted">
                      {unreadCount} unread of {notifications.length}
                    </span>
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
                  </>
                }
                count={notifications.length}
                icon={<InboxIcon />}
                label="Notifications"
                title="Notifications"
              >
                {notifications.length === 0 ? (
                  <EmptyState icon={<InboxIcon />}>
                    {unreadOnly ? "Nothing unread." : "No notifications."}
                  </EmptyState>
                ) : (
                  <ul className="plain-list record-list work-rows">
                    {notifications.map((notification) => (
                      <li
                        className="item-row"
                        key={`${notification.projectId}/${notification.changeSeq}`}
                      >
                        <NotificationIcon notification={notification} />
                        <div className="record-main">
                          <ChangeTarget notification={notification} />
                          <MetaRow>
                            <MetaItem icon={<ProjectsIcon size={14} />}>
                              <Link
                                href={`/projects/${encodeURIComponent(notification.projectId)}`}
                              >
                                {notification.projectTitle}
                              </Link>
                            </MetaItem>
                            <MetaItem icon={<TagIcon size={14} />}>
                              {changeLabel(notification.type)}
                            </MetaItem>
                            <MetaItem icon={<ClockIcon size={14} />}>
                              <DateTime value={notification.createdAt} />
                            </MetaItem>
                          </MetaRow>
                        </div>
                        <span className="work-row-badges">
                          {notification.readAt === null ? (
                            <StatusBadge icon="alert" tone="warning">
                              Unread
                            </StatusBadge>
                          ) : (
                            <StatusBadge icon="check" tone="neutral">
                              Read
                            </StatusBadge>
                          )}
                          <Button
                            aria-label={`Mark read: ${targetLabel(notification)}, ${changeLabel(notification.type)}`}
                            disabled={busy || notification.readAt !== null}
                            onClick={() => onMarkRead(notification)}
                            type="button"
                          >
                            Mark read
                          </Button>
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </Section>
            </div>

            <aside className="aside-panel">
              <Section
                count={subscriptions.length}
                icon={<ProjectsIcon />}
                label="Project notifications"
                title="Project notifications"
              >
                {subscriptions.length === 0 ? (
                  <EmptyState icon={<ProjectsIcon />}>
                    No project notifications.
                  </EmptyState>
                ) : (
                  <ul className="plain-list record-list work-rows">
                    {subscriptions.map((subscription) => (
                      <li className="item-row" key={subscription.projectId}>
                        <span className="work-state-icon" data-tone="neutral">
                          <ProjectsIcon size={16} />
                        </span>
                        <div className="record-main">
                          <Link
                            className="item-title"
                            href={`/projects/${encodeURIComponent(subscription.projectId)}`}
                          >
                            {subscription.projectTitle}
                          </Link>
                        </div>
                        <span className="work-row-badges">
                          {subscription.muted ? (
                            <StatusBadge icon="pause" tone="warning">
                              Muted
                            </StatusBadge>
                          ) : (
                            <StatusBadge icon="play" tone="success">
                              On
                            </StatusBadge>
                          )}
                          <Button
                            aria-label={`${subscription.muted ? "Unmute" : "Mute"}: ${subscription.projectTitle}`}
                            disabled={busy}
                            onClick={() => onToggleMuted(subscription)}
                            type="button"
                          >
                            {subscription.muted ? "Unmute" : "Mute"}
                          </Button>
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </Section>
            </aside>
          </div>
        </>
      )}
    </>
  );
}
