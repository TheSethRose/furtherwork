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
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  StatusBadge,
  type StatusIcon,
  type StatusTone,
} from "../../components/badges";
import { EmptyState } from "../../components/empty-state";
import {
  AlertIcon,
  BranchIcon,
  CheckIcon,
  DownloadIcon,
  HistoryIcon,
  LayersIcon,
  ProjectsIcon,
  TransferIcon,
  UploadIcon,
} from "../../components/icons";
import { Mono } from "../../components/mono";
import { PageHeader } from "../../components/page-header";
import { Section } from "../../components/section";
import { StatRow, StatTile } from "../../components/stats";
import { countOf } from "../../lib/format";
import {
  ApiError,
  errorMessage,
  listProjects,
  type VisibleProject,
} from "../account/api";
import "../agents/admin.css";
import {
  dryRunImportBundleApi,
  type ExportBundleResponse,
  exportProjectBundleApi,
  IMPORT_CLASSIFICATIONS,
  type ImportPlan,
  type ImportProjectBundleResult,
  importBundleApi,
  listTransferBundlesApi,
  newOperationId,
  type TransferBundleSummary,
} from "./api";

const CLASSIFICATION_LABEL: Record<string, string> = {
  new: "New",
  identical: "Already here",
  divergent: "Different",
  missing_dependency: "Missing an earlier version",
  unsupported: "Can't be imported",
};

const CLASSIFICATION_BADGES: Record<
  string,
  { tone: StatusTone; icon: StatusIcon }
> = {
  new: { tone: "info", icon: "info" },
  identical: { tone: "success", icon: "check" },
  divergent: { tone: "warning", icon: "alert" },
  missing_dependency: { tone: "danger", icon: "alert" },
  unsupported: { tone: "danger", icon: "x" },
};

function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

export function TransferView() {
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [signedOut, setSignedOut] = useState(false);
  const [projects, setProjects] = useState<VisibleProject[]>([]);
  const [bundles, setBundles] = useState<TransferBundleSummary[]>([]);

  const [exportProjectId, setExportProjectId] = useState("");
  const [exported, setExported] = useState<ExportBundleResponse | null>(null);

  const [bundleId, setBundleId] = useState("");
  const [plan, setPlan] = useState<ImportPlan | null>(null);
  const [imported, setImported] = useState<ImportProjectBundleResult | null>(
    null,
  );
  const operationRef = useRef<{ bundleId: string; operationId: string } | null>(
    null,
  );

  const load = useCallback(async () => {
    const [visible, stored] = await Promise.all([
      listProjects(),
      listTransferBundlesApi(),
    ]);
    setProjects(visible.projects);
    setBundles(stored.bundles);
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

  function onExport() {
    void run(async () => {
      if (exportProjectId === "") {
        setError("Choose a project to export.");
        return;
      }
      const result = await exportProjectBundleApi(exportProjectId);
      setExported(result);
      setBundleId(result.bundleId);
      await load();
    });
  }

  function onDryRun() {
    void run(async () => {
      const id = bundleId.trim();
      if (id === "") {
        setError("Enter or choose an export ID.");
        return;
      }
      const result = await dryRunImportBundleApi(id);
      setPlan(result.plan);
      setImported(null);
      operationRef.current = null;
    });
  }

  function onImport() {
    void run(async () => {
      const id = bundleId.trim();
      if (id === "") {
        setError("Enter or choose an export ID.");
        return;
      }
      if (plan === null || plan.bundleId !== id) {
        setError("Preview the import first.");
        return;
      }
      const operationId =
        operationRef.current?.bundleId === id
          ? operationRef.current.operationId
          : newOperationId();
      operationRef.current = { bundleId: id, operationId };
      const result = await importBundleApi({ bundleId: id, operationId });
      setImported(result.result);
      operationRef.current = null;
      await load();
    });
  }

  function chooseBundle(id: string) {
    setBundleId(id);
    setPlan(null);
    setImported(null);
  }

  if (loading) return <p className="muted">Loading…</p>;

  const chosenIsListed = bundles.some((bundle) => bundle.bundleId === bundleId);
  const totalRevisions = bundles.reduce(
    (count, bundle) => count + bundle.revisionCount,
    0,
  );
  const totalOmissions = bundles.reduce(
    (count, bundle) => count + bundle.omissionsCount,
    0,
  );

  return (
    <>
      <PageHeader
        icon={
          <span className="kind-icon kind-tone" data-size={40}>
            <TransferIcon size={22} />
          </span>
        }
        title="Import and export"
      />
      {error === null ? null : (
        <p className="banner banner-error" role="alert">
          {error}
        </p>
      )}

      {signedOut ? (
        <Section
          icon={<TransferIcon />}
          label="Sign in"
          title="Sign in to export or import"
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
          <StatRow>
            <StatTile
              icon={<ProjectsIcon />}
              label="Projects"
              value={projects.length}
            />
            <StatTile
              icon={<LayersIcon />}
              label="Exports"
              value={bundles.length}
            />
            <StatTile
              icon={<HistoryIcon />}
              label="Versions"
              value={totalRevisions}
            />
            <StatTile
              icon={<AlertIcon />}
              label="Left out"
              tone={totalOmissions > 0 ? "warning" : "neutral"}
              value={totalOmissions}
            />
          </StatRow>

          <div className="split">
            <div className="flow">
              <Section
                count={bundles.length}
                icon={<LayersIcon />}
                label="Exports on this server"
                title="Exports on this server"
              >
                {bundles.length === 0 ? (
                  <EmptyState icon={<LayersIcon />}>
                    No exports you can see yet.
                  </EmptyState>
                ) : (
                  <div className="table-wrap">
                    <table className="data">
                      <thead>
                        <tr>
                          <th scope="col">Project</th>
                          <th scope="col">Export</th>
                          <th scope="col" className="num">
                            Versions
                          </th>
                          <th scope="col" className="num">
                            Left out
                          </th>
                          <th scope="col">Use</th>
                        </tr>
                      </thead>
                      <tbody>
                        {bundles.map((bundle) => (
                          <tr key={bundle.bundleId}>
                            <td>{bundle.projectTitle}</td>
                            <td>
                              <Mono>{bundle.bundleId}</Mono>
                            </td>
                            <td className="num">{bundle.revisionCount}</td>
                            <td className="num">{bundle.omissionsCount}</td>
                            <td>
                              <Button
                                type="button"
                                disabled={busy}
                                aria-label={`Use export: ${bundle.projectTitle}`}
                                onClick={() => chooseBundle(bundle.bundleId)}
                              >
                                <span className="btn-icon">
                                  <BranchIcon />
                                </span>
                                Use
                              </Button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </Section>

              <Section
                icon={<UploadIcon />}
                label="Import a project"
                title="Import a project"
              >
                <div className="form-stack">
                  <Field>
                    <FieldLabel>Choose an export</FieldLabel>
                    <Select
                      items={bundles.map((bundle) => ({
                        value: bundle.bundleId,
                        label: `${bundle.projectTitle} (${bundle.bundleId})`,
                      }))}
                      value={chosenIsListed ? bundleId : null}
                      onValueChange={(next) => chooseBundle(next ?? "")}
                    >
                      <SelectTrigger aria-label="Choose an export">
                        <SelectValue placeholder="Select an export" />
                      </SelectTrigger>
                      <SelectContent>
                        {bundles.map((bundle) => (
                          <SelectItem
                            key={bundle.bundleId}
                            value={bundle.bundleId}
                          >
                            {bundle.projectTitle} ({bundle.bundleId})
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field>
                    <FieldLabel>Export ID</FieldLabel>
                    <Input
                      name="bundle-id"
                      value={bundleId}
                      onValueChange={chooseBundle}
                      placeholder="Paste an export ID"
                    />
                  </Field>
                  <div>
                    <Button
                      data-variant="solid"
                      type="button"
                      disabled={busy}
                      onClick={onDryRun}
                    >
                      <HistoryIcon />
                      Preview import
                    </Button>
                  </div>
                </div>

                {plan === null ? null : (
                  <div className="stack" role="status">
                    <h3 className="admin-subhead">
                      <HistoryIcon />
                      Preview import
                    </h3>
                    <p className="muted">
                      {plan.projectTitle} ·{" "}
                      {plan.projectAction === "create"
                        ? "project will be created"
                        : "existing project will be used"}{" "}
                      · {plan.links.importable} of{" "}
                      {countOf(plan.links.inBundle, "link")} can be imported ·{" "}
                      {countOf(plan.attachments.count, "attachment")} (
                      {formatBytes(plan.attachments.totalBytes)})
                    </p>
                    <div className="table-wrap">
                      <table className="data">
                        <thead>
                          <tr>
                            <th scope="col">Outcome</th>
                            <th scope="col" className="num">
                              Versions
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          {IMPORT_CLASSIFICATIONS.map((classification) => {
                            const badge = CLASSIFICATION_BADGES[classification];
                            const label =
                              CLASSIFICATION_LABEL[classification] ??
                              classification;
                            return (
                              <tr key={classification}>
                                <td>
                                  {badge === undefined ? (
                                    label
                                  ) : (
                                    <StatusBadge
                                      icon={badge.icon}
                                      tone={badge.tone}
                                    >
                                      {label}
                                    </StatusBadge>
                                  )}
                                </td>
                                <td className="num">
                                  {plan.counts[classification]}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>

                    {plan.unresolvedOmissions ? (
                      <p className="banner banner-notice">
                        Some items rely on evidence that was left out of this
                        export. They will stay unresolved and won't be marked as
                        verified.
                      </p>
                    ) : null}

                    <p className="banner banner-notice">
                      People and access are not imported. This import adds{" "}
                      {countOf(plan.roleTransfer.memberships, "membership")},{" "}
                      {countOf(
                        plan.roleTransfer.agentGrants,
                        "agent with access",
                        "agents with access",
                      )}
                      ,{" "}
                      {countOf(
                        plan.roleTransfer.localAccounts,
                        "local account",
                      )}
                      , {countOf(plan.roleTransfer.sessions, "session")},{" "}
                      {countOf(plan.roleTransfer.invitations, "invitation")} and{" "}
                      {countOf(plan.roleTransfer.approvals, "approval")}.
                      Imported reviews are kept as a record of what the other
                      server said. They don't count as approval here.
                    </p>

                    <div>
                      <Button
                        data-variant="solid"
                        type="button"
                        disabled={busy}
                        onClick={onImport}
                      >
                        <UploadIcon />
                        Confirm import
                      </Button>
                    </div>
                  </div>
                )}

                {imported === null ? null : (
                  <div className="stack" role="status">
                    <h3 className="admin-subhead">
                      <CheckIcon />
                      Import complete
                    </h3>
                    <p className="muted">
                      {imported.imported.length} imported ·{" "}
                      {imported.skipped.length} already here ·{" "}
                      {imported.divergent.length} different ·{" "}
                      {countOf(imported.linksImported, "link")} ·{" "}
                      {countOf(imported.attachments.length, "attachment")}
                      {imported.replayed ? " · already done earlier" : ""}
                    </p>
                  </div>
                )}
              </Section>
            </div>

            <aside aria-label="Export" className="aside-panel">
              <Section
                icon={<DownloadIcon />}
                label="Export a project"
                title="Export a project"
              >
                {projects.length === 0 ? (
                  <p className="muted">No projects you can see.</p>
                ) : (
                  <div className="form-stack">
                    <Field>
                      <FieldLabel>Project</FieldLabel>
                      <Select
                        items={projects.map((project) => ({
                          value: project.id,
                          label: project.title,
                        }))}
                        value={exportProjectId === "" ? null : exportProjectId}
                        onValueChange={(next) => setExportProjectId(next ?? "")}
                      >
                        <SelectTrigger aria-label="Project">
                          <SelectValue placeholder="Select a project" />
                        </SelectTrigger>
                        <SelectContent>
                          {projects.map((project) => (
                            <SelectItem key={project.id} value={project.id}>
                              {project.title}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </Field>
                    <div>
                      <Button
                        data-variant="solid"
                        type="button"
                        disabled={busy}
                        onClick={onExport}
                      >
                        <DownloadIcon />
                        Export project
                      </Button>
                    </div>
                  </div>
                )}

                {exported === null ? null : (
                  <div className="stack" role="status">
                    <h3 className="admin-subhead">
                      <CheckIcon />
                      Export ready
                    </h3>
                    <div className="codes-block">
                      <pre>{exported.bundleId}</pre>
                    </div>
                    <p className="muted">
                      {countOf(exported.counts.revisions, "version")} ·{" "}
                      {countOf(exported.counts.attachments, "attachment")} ·{" "}
                      {countOf(exported.counts.reviews, "review")} ·{" "}
                      {exported.omissions.length} left out ·{" "}
                      {formatBytes(exported.counts.totalBytes)}
                    </p>
                    <p className="muted">{exported.integrityNote}</p>
                  </div>
                )}
              </Section>
            </aside>
          </div>
        </>
      )}
    </>
  );
}
