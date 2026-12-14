"use client";

import type {
  Provenance,
  ReuseTerms,
  RevisionRef,
} from "@furtherwork/contracts";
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
import { Textarea } from "@ui-sdk/react/textarea";
import Link from "next/link";
import type { FormEvent } from "react";
import { useCallback, useEffect, useState } from "react";
import { errorMessage, formatDateTime } from "../account/api";
import type { RecordSummary } from "../records/api";
import { listRecords } from "../records/api";
import type {
  MethodDetail,
  MethodListItem,
  ToolComparison,
  ToolDetail,
  WithdrawResult,
} from "./api";
import {
  compareTools,
  getMethodDetail,
  getToolDetail,
  INERT_EXECUTION_NOTICE,
  listProjectMethods,
  newOperationId,
  publishMethod,
  publishTool,
  recordMethodTransfer,
  withdrawMethodOrTool,
} from "./api";

type Visibility = "public" | "private";
type ReuseValue =
  | "CC-BY-4.0"
  | "CC0-1.0"
  | "MIT"
  | "no_reuse_granted"
  | "custom";
type TransferOutcome = "adapted" | "rejected_analogy";

const visibilityItems = [
  { value: "public", label: "Public" },
  { value: "private", label: "Private" },
];

const reuseItems = [
  { value: "CC-BY-4.0", label: "CC BY 4.0" },
  { value: "CC0-1.0", label: "CC0 1.0" },
  { value: "MIT", label: "MIT" },
  { value: "no_reuse_granted", label: "No reuse granted" },
  { value: "custom", label: "Custom terms" },
];

const outcomeItems = [
  { value: "adapted", label: "Adapted" },
  { value: "rejected_analogy", label: "Rejected analogy" },
];

function splitLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function refKey(ref: RevisionRef): string {
  return `${ref.originId}/${ref.recordId}/${ref.revisionId}`;
}

function parseRefKey(key: string): RevisionRef | null {
  const parts = key.split("/");
  if (parts.length !== 3) return null;
  const [originId, recordId, revisionId] = parts as [string, string, string];
  return { originId, recordId, revisionId };
}

function parseDependencies(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of splitLines(text)) {
    const eq = line.indexOf("=");
    if (eq > 0) result[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return result;
}

function buildReuse(value: ReuseValue, custom: string): ReuseTerms {
  if (value === "no_reuse_granted") return { type: "no_reuse_granted" };
  if (value === "custom") {
    return { type: "custom", terms: custom.trim() || "Custom terms" };
  }
  return { type: "license", spdxId: value };
}

function buildProvenance(citation: string): Provenance {
  const trimmed = citation.trim();
  return { sources: trimmed.length > 0 ? [{ citation: trimmed }] : [] };
}

interface MetaState {
  visibility: Visibility;
  reuse: ReuseValue;
  customTerms: string;
  citation: string;
}

const emptyMeta: MetaState = {
  visibility: "private",
  reuse: "CC-BY-4.0",
  customTerms: "",
  citation: "",
};

function MetaFields({
  meta,
  setMeta,
  idPrefix,
}: {
  meta: MetaState;
  setMeta: (patch: Partial<MetaState>) => void;
  idPrefix: string;
}) {
  return (
    <>
      <Field>
        <FieldLabel>Visibility</FieldLabel>
        <Select
          items={visibilityItems}
          value={meta.visibility}
          onValueChange={(value) => {
            if (value === "public" || value === "private") {
              setMeta({ visibility: value });
            }
          }}
        >
          <SelectTrigger aria-label="Visibility">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {visibilityItems.map((item) => (
              <SelectItem key={item.value} value={item.value}>
                {item.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
      <Field>
        <FieldLabel>Reuse terms</FieldLabel>
        <Select
          items={reuseItems}
          value={meta.reuse}
          onValueChange={(value) => {
            if (
              value === "CC-BY-4.0" ||
              value === "CC0-1.0" ||
              value === "MIT" ||
              value === "no_reuse_granted" ||
              value === "custom"
            ) {
              setMeta({ reuse: value });
            }
          }}
        >
          <SelectTrigger aria-label="Reuse terms">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {reuseItems.map((item) => (
              <SelectItem key={item.value} value={item.value}>
                {item.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
      {meta.reuse === "custom" ? (
        <Field>
          <FieldLabel>Custom terms</FieldLabel>
          <Textarea
            name={`${idPrefix}-customTerms`}
            required
            rows={3}
            value={meta.customTerms}
            onValueChange={(value) => setMeta({ customTerms: value })}
          />
        </Field>
      ) : null}
      <Field>
        <FieldLabel>Source citation (optional)</FieldLabel>
        <Input
          name={`${idPrefix}-citation`}
          value={meta.citation}
          onValueChange={(value) => setMeta({ citation: value })}
          placeholder="Book, paper, page or section"
        />
      </Field>
    </>
  );
}

function TextField({
  label,
  name,
  value,
  onChange,
  required = false,
}: {
  label: string;
  name: string;
  value: string;
  onChange: (value: string) => void;
  required?: boolean;
}) {
  return (
    <Field>
      <FieldLabel>{label}</FieldLabel>
      <Input
        name={name}
        required={required}
        value={value}
        onValueChange={onChange}
      />
    </Field>
  );
}

function LinesField({
  label,
  name,
  value,
  onChange,
  required = false,
}: {
  label: string;
  name: string;
  value: string;
  onChange: (value: string) => void;
  required?: boolean;
}) {
  return (
    <Field>
      <FieldLabel>{label}</FieldLabel>
      <Textarea
        name={name}
        required={required}
        rows={4}
        value={value}
        onValueChange={onChange}
      />
    </Field>
  );
}

function RefSelect({
  label,
  name,
  value,
  onChange,
  options,
  noneLabel,
}: {
  label: string;
  name: string;
  value: string;
  onChange: (value: string) => void;
  options: Array<{ key: string; label: string }>;
  noneLabel?: string;
}) {
  const items = [
    ...(noneLabel !== undefined ? [{ value: "", label: noneLabel }] : []),
    ...options.map((option) => ({ value: option.key, label: option.label })),
  ];
  return (
    <Field>
      <FieldLabel>{label}</FieldLabel>
      <Select
        items={items}
        value={value === "" ? null : value}
        onValueChange={(next) => onChange(next ?? "")}
      >
        <SelectTrigger aria-label={label}>
          <SelectValue
            placeholder={noneLabel ?? `Select ${label.toLowerCase()}`}
          />
        </SelectTrigger>
        <SelectContent>
          {items.map((item) => (
            <SelectItem key={item.value || "none"} value={item.value}>
              {item.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <span hidden>
        <input name={name} readOnly value={value} />
      </span>
    </Field>
  );
}

function ComparisonTable({ comparison }: { comparison: ToolComparison }) {
  return (
    <div>
      <p className="muted">{comparison.changedCount} changed</p>
      <div className="table-wrap">
        <table className="data">
          <thead>
            <tr>
              <th scope="col">Field</th>
              <th scope="col">Left</th>
              <th scope="col">Right</th>
            </tr>
          </thead>
          <tbody>
            {comparison.fields.map((field) => (
              <tr key={field.field}>
                <td>{field.field}</td>
                <td className="diff-server">{field.left || "—"}</td>
                <td className="diff-draft">{field.right || "—"}</td>
              </tr>
            ))}
            {comparison.dependencyChanges.map((dep) => (
              <tr key={dep.name}>
                <td>dependency: {dep.name}</td>
                <td className="diff-server">{dep.left || "—"}</td>
                <td className="diff-draft">{dep.right || "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function MethodsView({ projectId }: { projectId: string }) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [methods, setMethods] = useState<MethodListItem[]>([]);
  const [tools, setTools] = useState<RecordSummary[]>([]);
  const [methodDetail, setMethodDetail] = useState<MethodDetail | null>(null);
  const [toolDetail, setToolDetail] = useState<ToolDetail | null>(null);
  const [comparison, setComparison] = useState<ToolComparison | null>(null);
  const [withdrawResult, setWithdrawResult] = useState<WithdrawResult | null>(
    null,
  );
  const [busy, setBusy] = useState(false);

  // Method form
  const [mTitle, setMTitle] = useState("");
  const [mBody, setMBody] = useState("");
  const [mPurpose, setMPurpose] = useState("");
  const [mInputShape, setMInputShape] = useState("");
  const [mPreserved, setMPreserved] = useState("");
  const [mAssumptions, setMAssumptions] = useState("");
  const [mFailures, setMFailures] = useState("");
  const [mFieldNames, setMFieldNames] = useState("");
  const [mMeta, setMMeta] = useState<MetaState>(emptyMeta);
  const [mOp, setMOp] = useState(newOperationId);

  // Tool form
  const [tTitle, setTTitle] = useState("");
  const [tBody, setTBody] = useState("");
  const [tVersion, setTVersion] = useState("");
  const [tSourceRef, setTSourceRef] = useState("");
  const [tDeps, setTDeps] = useState("");
  const [tExpected, setTExpected] = useState("");
  const [tPermissions, setTPermissions] = useState("");
  const [tLimitations, setTLimitations] = useState("");
  const [tWorked, setTWorked] = useState("");
  const [tCheck, setTCheck] = useState("");
  const [tForkKey, setTForkKey] = useState("");
  const [tMeta, setTMeta] = useState<MetaState>(emptyMeta);
  const [tOp, setTOp] = useState(newOperationId);

  // Transfer form
  const [xSourceKey, setXSourceKey] = useState("");
  const [xTitle, setXTitle] = useState("");
  const [xBody, setXBody] = useState("");
  const [xSourceField, setXSourceField] = useState("");
  const [xTargetField, setXTargetField] = useState("");
  const [xOutcome, setXOutcome] = useState<TransferOutcome>("adapted");
  const [xChanged, setXChanged] = useState("");
  const [xFailure, setXFailure] = useState("");
  const [xAchieved, setXAchieved] = useState("");
  const [xMeta, setXMeta] = useState<MetaState>(emptyMeta);
  const [xOp, setXOp] = useState(newOperationId);

  // Compare + withdraw
  const [leftKey, setLeftKey] = useState("");
  const [rightKey, setRightKey] = useState("");
  const [wKey, setWKey] = useState("");
  const [wKind, setWKind] = useState<"method" | "tool">("method");
  const [wReason, setWReason] = useState("");
  const [wOp, setWOp] = useState(newOperationId);

  const load = useCallback(async () => {
    const [methodsResult, toolsResult] = await Promise.all([
      listProjectMethods(projectId),
      listRecords(projectId, "tool", 100),
    ]);
    setMethods(methodsResult.methods);
    setTools(toolsResult.records);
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

  async function run(action: () => Promise<void>, done?: string) {
    setBusy(true);
    setError(null);
    try {
      await action();
      if (done !== undefined) setNotice(done);
    } catch (actionError) {
      setError(errorMessage(actionError));
    } finally {
      setBusy(false);
    }
  }

  const methodOptions = methods.map((method) => ({
    key: refKey(method.ref),
    label: `${method.title} (${method.ref.revisionId.slice(0, 8)})`,
  }));
  const toolOptions = tools.map((tool) => ({
    key: refKey(tool.ref),
    label: `${tool.title} (${tool.ref.revisionId.slice(0, 8)})`,
  }));

  function onPublishMethod(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void run(async () => {
      await publishMethod(projectId, {
        operationId: mOp,
        title: mTitle.trim(),
        body: mBody.trim(),
        purpose: mPurpose.trim(),
        inputShape: mInputShape.trim(),
        preservedProperties: splitLines(mPreserved),
        assumptions: splitLines(mAssumptions),
        failureConditions: splitLines(mFailures),
        fieldNames: splitLines(mFieldNames),
        visibility: mMeta.visibility,
        reuseTerms: buildReuse(mMeta.reuse, mMeta.customTerms),
        provenance: buildProvenance(mMeta.citation),
        links: [],
      });
      setMOp(newOperationId());
      setMTitle("");
      setMBody("");
      setMPurpose("");
      setMInputShape("");
      setMPreserved("");
      setMAssumptions("");
      setMFailures("");
      setMFieldNames("");
      await load();
    }, "Method published.");
  }

  function onPublishTool(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void run(async () => {
      const forkedFromRef = tForkKey === "" ? null : parseRefKey(tForkKey);
      await publishTool(projectId, {
        operationId: tOp,
        title: tTitle.trim(),
        body: tBody.trim(),
        version: tVersion.trim(),
        sourceRef: tSourceRef.trim(),
        dependencyVersions: parseDependencies(tDeps),
        expectedOutputs: tExpected.trim(),
        requestedPermissions: splitLines(tPermissions),
        knownLimitations: splitLines(tLimitations),
        workedExample: tWorked.trim(),
        runnableCheck: tCheck.trim(),
        visibility: tMeta.visibility,
        reuseTerms: buildReuse(tMeta.reuse, tMeta.customTerms),
        provenance: buildProvenance(tMeta.citation),
        links: [],
        ...(forkedFromRef !== null ? { forkedFromRef } : {}),
      });
      setTOp(newOperationId());
      setTTitle("");
      setTBody("");
      setTVersion("");
      setTSourceRef("");
      setTDeps("");
      setTExpected("");
      setTPermissions("");
      setTLimitations("");
      setTWorked("");
      setTCheck("");
      setTForkKey("");
      await load();
    }, "Tool published. It is inert data only.");
  }

  function onTransfer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const sourceMethodRef = parseRefKey(xSourceKey);
    if (sourceMethodRef === null) {
      setError("Choose a source method.");
      return;
    }
    void run(async () => {
      await recordMethodTransfer(projectId, {
        operationId: xOp,
        sourceMethodRef,
        adaptedTitle: xTitle.trim(),
        adaptedBody: xBody.trim(),
        sourceField: xSourceField.trim(),
        targetField: xTargetField.trim(),
        outcome: xOutcome,
        whatChanged: xChanged.trim(),
        ...(xOutcome === "rejected_analogy" && xFailure.trim().length > 0
          ? { analogyFailure: xFailure.trim() }
          : {}),
        achieved: xAchieved.trim(),
        visibility: xMeta.visibility,
        reuseTerms: buildReuse(xMeta.reuse, xMeta.customTerms),
        provenance: buildProvenance(xMeta.citation),
      });
      setXOp(newOperationId());
      setXTitle("");
      setXBody("");
      setXSourceField("");
      setXTargetField("");
      setXChanged("");
      setXFailure("");
      setXAchieved("");
      await load();
    }, "Transfer recorded.");
  }

  function onCompare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const leftRef = parseRefKey(leftKey);
    const rightRef = parseRefKey(rightKey);
    if (leftRef === null || rightRef === null) {
      setError("Choose two tool revisions to compare.");
      return;
    }
    void run(async () => {
      const result = await compareTools(leftRef, rightRef);
      setComparison(result.comparison);
    });
  }

  function onWithdraw(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const ref = parseRefKey(wKey);
    if (ref === null) {
      setError("Choose a method or tool revision to withdraw.");
      return;
    }
    void run(async () => {
      const result = await withdrawMethodOrTool(projectId, {
        operationId: wOp,
        originId: ref.originId,
        revisionId: ref.revisionId,
        reason: wReason.trim(),
      });
      setWOp(newOperationId());
      setWithdrawResult(result);
      await load();
    }, "Withdrawn.");
  }

  if (loading) return <p>Loading…</p>;

  return (
    <>
      <div className="row-between">
        <h1>Methods and tools</h1>
        <Link href={`/projects/${encodeURIComponent(projectId)}`}>
          Project overview
        </Link>
      </div>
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

      <section className="card" aria-label="Reusable methods">
        <h2>Reusable methods</h2>
        {methods.length === 0 ? (
          <p className="muted">No methods yet.</p>
        ) : (
          <ul className="plain-list record-list">
            {methods.map((method) => (
              <li key={method.ref.revisionId}>
                <div className="row-between">
                  <span>{method.title}</span>
                  <span className="badge">
                    {method.withdrawn ? "withdrawn" : method.visibility}
                  </span>
                </div>
                {method.card ? <p>{method.card.purpose}</p> : null}
                <p className="muted">
                  {method.downstreamUseCount} downstream use
                  {method.downstreamUseCount === 1 ? "" : "s"} ·{" "}
                  {formatDateTime(method.updatedAt)}
                </p>
                <div className="form-row">
                  <Button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        const result = await getMethodDetail(
                          method.ref.recordId,
                          method.ref.originId,
                        );
                        setMethodDetail(result.detail);
                      })
                    }
                  >
                    View
                  </Button>
                  <Button
                    type="button"
                    disabled={busy}
                    onClick={() => setXSourceKey(refKey(method.ref))}
                  >
                    Use as transfer source
                  </Button>
                  <Button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setWKind("method");
                      setWKey(refKey(method.ref));
                    }}
                  >
                    Withdraw
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
        {methodDetail ? (
          <div>
            <h3>{methodDetail.revision.content.title}</h3>
            <p className="muted">{methodDetail.citation}</p>
            {methodDetail.card ? (
              <>
                <p>
                  <span className="muted">Purpose: </span>
                  {methodDetail.card.purpose}
                </p>
                <p>
                  <span className="muted">Input shape: </span>
                  {methodDetail.card.inputShape}
                </p>
                <p>
                  <span className="muted">Preserved: </span>
                  {methodDetail.card.preservedProperties.join(", ")}
                </p>
                <p>
                  <span className="muted">Assumptions: </span>
                  {methodDetail.card.assumptions.join(", ")}
                </p>
                <p>
                  <span className="muted">Fails when: </span>
                  {methodDetail.card.failureConditions.join(", ")}
                </p>
                <p>
                  <span className="muted">Field names: </span>
                  {methodDetail.card.fieldNames.join(", ")}
                </p>
                {methodDetail.card.withdrawnAt ? (
                  <p role="alert">
                    Withdrawn: {methodDetail.card.withdrawalReason}
                  </p>
                ) : null}
              </>
            ) : null}
            <p>{methodDetail.revision.content.body}</p>
            {methodDetail.transfers.length > 0 ? (
              <ul className="plain-list">
                {methodDetail.transfers.map((transfer) => (
                  <li key={transfer.id}>
                    {transfer.sourceField} → {transfer.targetField}:{" "}
                    {transfer.outcome} — {transfer.whatChanged}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}
      </section>

      <section className="card" aria-label="Publish a method">
        <h2>Publish a method</h2>
        <form className="form-stack" onSubmit={onPublishMethod}>
          <TextField
            label="Title"
            name="methodTitle"
            required
            value={mTitle}
            onChange={setMTitle}
          />
          <LinesField
            label="Body"
            name="methodBody"
            required
            value={mBody}
            onChange={setMBody}
          />
          <TextField
            label="Purpose"
            name="purpose"
            required
            value={mPurpose}
            onChange={setMPurpose}
          />
          <TextField
            label="Input shape"
            name="inputShape"
            required
            value={mInputShape}
            onChange={setMInputShape}
          />
          <LinesField
            label="Preserved properties (one per line)"
            name="preservedProperties"
            required
            value={mPreserved}
            onChange={setMPreserved}
          />
          <LinesField
            label="Assumptions (one per line)"
            name="assumptions"
            required
            value={mAssumptions}
            onChange={setMAssumptions}
          />
          <LinesField
            label="Failure conditions (one per line)"
            name="failureConditions"
            required
            value={mFailures}
            onChange={setMFailures}
          />
          <LinesField
            label="Field names (one per line)"
            name="fieldNames"
            required
            value={mFieldNames}
            onChange={setMFieldNames}
          />
          <MetaFields
            idPrefix="method"
            meta={mMeta}
            setMeta={(patch) => setMMeta((c) => ({ ...c, ...patch }))}
          />
          <div className="form-row">
            <Button type="submit" disabled={busy}>
              Publish method
            </Button>
          </div>
        </form>
      </section>

      <section className="card" aria-label="Tools">
        <h2>Tools</h2>
        <p className="banner banner-notice" role="note">
          {INERT_EXECUTION_NOTICE}
        </p>
        {tools.length === 0 ? (
          <p className="muted">No tools yet.</p>
        ) : (
          <ul className="plain-list record-list">
            {tools.map((tool) => (
              <li key={tool.ref.revisionId}>
                <div className="row-between">
                  <span>{tool.title}</span>
                  <span className="badge">inert</span>
                </div>
                <div className="form-row">
                  <Button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        const result = await getToolDetail(
                          tool.ref.recordId,
                          tool.ref.originId,
                        );
                        setToolDetail(result.detail);
                      })
                    }
                  >
                    View
                  </Button>
                  <Button
                    type="button"
                    disabled={busy}
                    onClick={() => setTForkKey(refKey(tool.ref))}
                  >
                    Fork
                  </Button>
                  <Button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setWKind("tool");
                      setWKey(refKey(tool.ref));
                    }}
                  >
                    Withdraw
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
        {toolDetail ? (
          <div>
            <h3>{toolDetail.revision.content.title}</h3>
            <p className="muted">{toolDetail.citation}</p>
            <p className="banner banner-notice" role="note">
              {INERT_EXECUTION_NOTICE}
            </p>
            {toolDetail.manifest ? (
              <>
                <p>
                  <span className="muted">Version: </span>
                  {toolDetail.manifest.version}
                </p>
                <p>
                  <span className="muted">Source ref: </span>
                  {toolDetail.manifest.sourceRef}
                </p>
                <p>
                  <span className="muted">Expected outputs: </span>
                  {toolDetail.manifest.expectedOutputs}
                </p>
                <p>
                  <span className="muted">Requested permissions: </span>
                  {toolDetail.manifest.requestedPermissions.join(", ") || "—"}
                </p>
                <p>
                  <span className="muted">Known limitations: </span>
                  {toolDetail.manifest.knownLimitations.join(", ") || "—"}
                </p>
                <p>
                  <span className="muted">Worked example: </span>
                  {toolDetail.manifest.workedExample}
                </p>
                <p>
                  <span className="muted">Runnable check (not run): </span>
                  <code>{toolDetail.manifest.runnableCheck}</code>
                </p>
                {toolDetail.manifest.withdrawnAt ? (
                  <p role="alert">
                    Withdrawn: {toolDetail.manifest.withdrawalReason}
                  </p>
                ) : null}
              </>
            ) : null}
            <p>{toolDetail.revision.content.body}</p>
            {toolDetail.forkComparison ? (
              <ComparisonTable comparison={toolDetail.forkComparison} />
            ) : null}
            {toolDetail.forks.length > 0 ? (
              <p>
                <span className="muted">Forks: </span>
                {toolDetail.forks
                  .map((fork) => `${fork.title} v${fork.version}`)
                  .join(", ")}
              </p>
            ) : null}
          </div>
        ) : null}
      </section>

      <section className="card" aria-label="Publish an inert tool">
        <h2>Publish an inert tool</h2>
        <p className="banner banner-notice" role="note">
          {INERT_EXECUTION_NOTICE}
        </p>
        <form className="form-stack" onSubmit={onPublishTool}>
          <TextField
            label="Title"
            name="toolTitle"
            required
            value={tTitle}
            onChange={setTTitle}
          />
          <LinesField
            label="Body"
            name="toolBody"
            required
            value={tBody}
            onChange={setTBody}
          />
          <TextField
            label="Version"
            name="version"
            required
            value={tVersion}
            onChange={setTVersion}
          />
          <TextField
            label="Source ref"
            name="sourceRef"
            required
            value={tSourceRef}
            onChange={setTSourceRef}
          />
          <LinesField
            label="Dependency versions (name=version, one per line)"
            name="dependencyVersions"
            value={tDeps}
            onChange={setTDeps}
          />
          <LinesField
            label="Expected outputs"
            name="expectedOutputs"
            required
            value={tExpected}
            onChange={setTExpected}
          />
          <LinesField
            label="Requested permissions (one per line)"
            name="requestedPermissions"
            value={tPermissions}
            onChange={setTPermissions}
          />
          <LinesField
            label="Known limitations (one per line)"
            name="knownLimitations"
            value={tLimitations}
            onChange={setTLimitations}
          />
          <LinesField
            label="Worked example"
            name="workedExample"
            required
            value={tWorked}
            onChange={setTWorked}
          />
          <LinesField
            label="Runnable check (stored only, never run here)"
            name="runnableCheck"
            required
            value={tCheck}
            onChange={setTCheck}
          />
          <RefSelect
            label="Forked from"
            name="forkedFrom"
            noneLabel="Not a fork"
            value={tForkKey}
            onChange={setTForkKey}
            options={toolOptions}
          />
          <MetaFields
            idPrefix="tool"
            meta={tMeta}
            setMeta={(patch) => setTMeta((c) => ({ ...c, ...patch }))}
          />
          <div className="form-row">
            <Button type="submit" disabled={busy}>
              Publish inert tool
            </Button>
          </div>
        </form>
      </section>

      <section className="card" aria-label="Compare tool versions">
        <h2>Compare tool versions</h2>
        <p className="banner banner-notice" role="note">
          {INERT_EXECUTION_NOTICE}
        </p>
        <form className="form-stack" onSubmit={onCompare}>
          <RefSelect
            label="Left revision"
            name="leftRef"
            value={leftKey}
            onChange={setLeftKey}
            options={toolOptions}
          />
          <RefSelect
            label="Right revision"
            name="rightRef"
            value={rightKey}
            onChange={setRightKey}
            options={toolOptions}
          />
          <div className="form-row">
            <Button type="submit" disabled={busy}>
              Compare
            </Button>
          </div>
        </form>
        {comparison ? <ComparisonTable comparison={comparison} /> : null}
      </section>

      <section className="card" aria-label="Record a cross-field transfer">
        <h2>Record a cross-field transfer</h2>
        <form className="form-stack" onSubmit={onTransfer}>
          <RefSelect
            label="Source method"
            name="sourceMethod"
            value={xSourceKey}
            onChange={setXSourceKey}
            options={methodOptions}
          />
          <TextField
            label="Adapted title"
            name="adaptedTitle"
            required
            value={xTitle}
            onChange={setXTitle}
          />
          <LinesField
            label="Adapted body"
            name="adaptedBody"
            required
            value={xBody}
            onChange={setXBody}
          />
          <TextField
            label="Source field"
            name="sourceField"
            required
            value={xSourceField}
            onChange={setXSourceField}
          />
          <TextField
            label="Target field"
            name="targetField"
            required
            value={xTargetField}
            onChange={setXTargetField}
          />
          <Field>
            <FieldLabel>Outcome</FieldLabel>
            <Select
              items={outcomeItems}
              value={xOutcome}
              onValueChange={(value) => {
                if (value === "adapted" || value === "rejected_analogy") {
                  setXOutcome(value);
                }
              }}
            >
              <SelectTrigger aria-label="Outcome">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {outcomeItems.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <LinesField
            label="What changed"
            name="whatChanged"
            required
            value={xChanged}
            onChange={setXChanged}
          />
          {xOutcome === "rejected_analogy" ? (
            <LinesField
              label="Why the analogy fails"
              name="analogyFailure"
              required
              value={xFailure}
              onChange={setXFailure}
            />
          ) : null}
          <LinesField
            label="Achieved"
            name="achieved"
            required
            value={xAchieved}
            onChange={setXAchieved}
          />
          <MetaFields
            idPrefix="transfer"
            meta={xMeta}
            setMeta={(patch) => setXMeta((c) => ({ ...c, ...patch }))}
          />
          <div className="form-row">
            <Button type="submit" disabled={busy}>
              Record transfer
            </Button>
          </div>
        </form>
      </section>

      <section
        className="card"
        aria-label="Withdraw a defective method or tool"
      >
        <h2>Withdraw a defective method or tool</h2>
        <form className="form-stack" onSubmit={onWithdraw}>
          <RefSelect
            label={wKind === "method" ? "Method revision" : "Tool revision"}
            name="withdrawRef"
            value={wKey}
            onChange={setWKey}
            options={wKind === "method" ? methodOptions : toolOptions}
          />
          <div className="form-row">
            <Button
              type="button"
              disabled={busy}
              onClick={() => {
                setWKind("method");
                setWKey("");
              }}
            >
              Method
            </Button>
            <Button
              type="button"
              disabled={busy}
              onClick={() => {
                setWKind("tool");
                setWKey("");
              }}
            >
              Tool
            </Button>
          </div>
          <LinesField
            label="Reason"
            name="withdrawReason"
            required
            value={wReason}
            onChange={setWReason}
          />
          <div className="form-row">
            <Button type="submit" disabled={busy}>
              Withdraw
            </Button>
          </div>
        </form>
        {withdrawResult ? (
          <div role="status">
            <p>
              Withdrawn {withdrawResult.kind}{" "}
              <code>{withdrawResult.ref.revisionId}</code>
              {withdrawResult.withdrawnAt
                ? ` at ${formatDateTime(withdrawResult.withdrawnAt)}`
                : ""}
              .
            </p>
            {withdrawResult.affectedRevisionRefs.length > 0 ? (
              <>
                <p>Affected downstream revisions:</p>
                <ul className="plain-list">
                  {withdrawResult.affectedRevisionRefs.map((ref) => (
                    <li key={refKey(ref)}>
                      <code>
                        origin {ref.originId} · record {ref.recordId} · revision{" "}
                        {ref.revisionId}
                      </code>
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <p className="muted">No downstream revisions depend on it.</p>
            )}
          </div>
        ) : null}
      </section>
    </>
  );
}
