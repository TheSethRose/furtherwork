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
  ApiError,
  errorMessage,
  listProjects,
  type VisibleProject,
} from "../account/api";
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
  identical: "Identical",
  divergent: "Divergent",
  missing_dependency: "Missing dependency",
  unsupported: "Unsupported",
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
        setError("Enter or choose a bundle ID.");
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
        setError("Enter or choose a bundle ID.");
        return;
      }
      if (plan === null || plan.bundleId !== id) {
        setError("Run the dry-run report before importing.");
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

  return (
    <>
      <h1>Transfer</h1>
      {error === null ? null : (
        <p className="banner banner-error" role="alert">
          {error}
        </p>
      )}

      {signedOut ? (
        <section className="card" aria-label="Sign in">
          <h2>Sign in to export or import</h2>
          <p>
            <Link href="/account">Account</Link>
          </p>
        </section>
      ) : (
        <>
          <section className="card" aria-label="Export a project">
            <h2>Export</h2>
            {projects.length === 0 ? (
              <p className="muted">No projects you can read.</p>
            ) : (
              <>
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
                  <Button type="button" disabled={busy} onClick={onExport}>
                    Export bundle
                  </Button>
                </div>
              </>
            )}

            {exported === null ? null : (
              <div className="stack" role="status">
                <h3>Bundle written</h3>
                <div className="codes-block">
                  <pre>{exported.bundleId}</pre>
                </div>
                <p className="muted">
                  {exported.counts.revisions} revisions ·{" "}
                  {exported.counts.attachments} attachments ·{" "}
                  {exported.counts.reviews} review claims ·{" "}
                  {exported.omissions.length} omissions ·{" "}
                  {formatBytes(exported.counts.totalBytes)}
                </p>
                <p className="muted">{exported.integrityNote}</p>
              </div>
            )}
          </section>

          <section className="card" aria-label="Bundles on this server">
            <h2>Bundles here</h2>
            {bundles.length === 0 ? (
              <p className="muted">No readable bundles yet.</p>
            ) : (
              <div className="table-wrap">
                <table className="data">
                  <thead>
                    <tr>
                      <th scope="col">Project</th>
                      <th scope="col">Bundle</th>
                      <th scope="col">Revisions</th>
                      <th scope="col">Omissions</th>
                      <th scope="col">Use</th>
                    </tr>
                  </thead>
                  <tbody>
                    {bundles.map((bundle) => (
                      <tr key={bundle.bundleId}>
                        <td>{bundle.projectTitle}</td>
                        <td>{bundle.bundleId}</td>
                        <td>{bundle.revisionCount}</td>
                        <td>{bundle.omissionsCount}</td>
                        <td>
                          <Button
                            type="button"
                            disabled={busy}
                            aria-label={`Use bundle: ${bundle.projectTitle}`}
                            onClick={() => chooseBundle(bundle.bundleId)}
                          >
                            Use
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="card" aria-label="Import a bundle">
            <h2>Import</h2>
            <Field>
              <FieldLabel>Listed bundle</FieldLabel>
              <Select
                items={bundles.map((bundle) => ({
                  value: bundle.bundleId,
                  label: `${bundle.projectTitle} (${bundle.bundleId})`,
                }))}
                value={chosenIsListed ? bundleId : null}
                onValueChange={(next) => chooseBundle(next ?? "")}
              >
                <SelectTrigger aria-label="Listed bundle">
                  <SelectValue placeholder="Select a bundle" />
                </SelectTrigger>
                <SelectContent>
                  {bundles.map((bundle) => (
                    <SelectItem key={bundle.bundleId} value={bundle.bundleId}>
                      {bundle.projectTitle} ({bundle.bundleId})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <Field>
              <FieldLabel>Bundle ID</FieldLabel>
              <Input
                name="bundle-id"
                value={bundleId}
                onValueChange={chooseBundle}
                placeholder="Paste a bundle ID"
              />
            </Field>
            <div>
              <Button type="button" disabled={busy} onClick={onDryRun}>
                Dry-run report
              </Button>
            </div>

            {plan === null ? null : (
              <div className="stack" role="status">
                <h3>Dry-run report</h3>
                <p className="muted">
                  {plan.projectTitle} ·{" "}
                  {plan.projectAction === "create"
                    ? "project will be created"
                    : "existing project will be used"}{" "}
                  · {plan.links.importable} of {plan.links.inBundle} links can
                  land · {plan.attachments.count} attachments (
                  {formatBytes(plan.attachments.totalBytes)})
                </p>
                <div className="table-wrap">
                  <table className="data">
                    <thead>
                      <tr>
                        <th scope="col">Outcome</th>
                        <th scope="col">Revisions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {IMPORT_CLASSIFICATIONS.map((classification) => (
                        <tr key={classification}>
                          <td>
                            {CLASSIFICATION_LABEL[classification] ??
                              classification}
                          </td>
                          <td>{plan.counts[classification]}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {plan.unresolvedOmissions ? (
                  <p className="banner banner-notice">
                    Some included items depend on evidence this bundle left out.
                    They stay unresolved here and are not marked verified.
                  </p>
                ) : null}

                <p className="banner banner-notice">
                  Roles stay here: {plan.roleTransfer.memberships} memberships ·{" "}
                  {plan.roleTransfer.agentGrants} agent grants ·{" "}
                  {plan.roleTransfer.localAccounts} local accounts ·{" "}
                  {plan.roleTransfer.sessions} sessions ·{" "}
                  {plan.roleTransfer.invitations} invitations ·{" "}
                  {plan.roleTransfer.approvals} approvals. Imported reviews stay
                  source claims, never local approval.
                </p>

                <div>
                  <Button type="button" disabled={busy} onClick={onImport}>
                    Confirm import
                  </Button>
                </div>
              </div>
            )}

            {imported === null ? null : (
              <div className="stack" role="status">
                <h3>Import complete</h3>
                <p className="muted">
                  {imported.imported.length} imported ·{" "}
                  {imported.skipped.length} skipped ·{" "}
                  {imported.divergent.length} divergent ·{" "}
                  {imported.linksImported} links · {imported.attachments.length}{" "}
                  attachments
                  {imported.replayed ? " · replayed" : ""}
                </p>
              </div>
            )}
          </section>
        </>
      )}
    </>
  );
}
