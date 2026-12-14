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
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";
import { Textarea } from "@ui-sdk/react/textarea";
import {
  Timeline,
  TimelineConnector,
  TimelineDescription,
  TimelineItem,
  TimelineMarker,
  TimelineTime,
  TimelineTitle,
} from "@ui-sdk/react/timeline";
import type { FormEvent, ReactNode } from "react";
import { useCallback, useEffect, useState } from "react";
import { StatusBadge, VisibilityBadge } from "../../components/badges";
import { DateTime } from "../../components/date-time";
import { Disclosure } from "../../components/disclosure";
import { EmptyState } from "../../components/empty-state";
import {
  AlertIcon,
  BookIcon,
  BranchIcon,
  ClockIcon,
  CopyIcon,
  LinkIcon,
  MethodIcon,
  PlusIcon,
  ShieldIcon,
  ToolIcon,
  TransferIcon,
  XIcon,
} from "../../components/icons";
import { KindIcon } from "../../components/kind-icon";
import { MetaItem, MetaRow } from "../../components/meta";
import { Mono } from "../../components/mono";
import { PageHeader } from "../../components/page-header";
import { Count, Section } from "../../components/section";
import { StatRow, StatTile } from "../../components/stats";
import { countOf, formatDateTime } from "../../lib/format";
import { errorMessage } from "../account/api";
import type { RecordSummary } from "../records/api";
import { listRecords } from "../records/api";
import { SafeTextView } from "../records/safe-text-view";
import type {
  MethodCard,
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
import "../search/search-methods.css";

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
  { value: "rejected_analogy", label: "Didn't work" },
];

/** The compare endpoint names fields by their stored keys. */
const TOOL_FIELD_LABELS: Record<string, string> = {
  title: "Title",
  body: "Body",
  version: "Version number",
  sourceRef: "Source code location",
  expectedOutputs: "Expected outputs",
  requestedPermissions: "Requested permissions",
  knownLimitations: "Known limitations",
  workedExample: "Worked example",
  runnableCheck: "Check you can run",
};

function splitLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function refKey(ref: RevisionRef): string {
  return `${ref.originId}/${ref.recordId}/${ref.revisionId}`;
}

function sameRecord(a: RevisionRef, b: RevisionRef): boolean {
  return a.originId === b.originId && a.recordId === b.recordId;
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
        <Field className="field-wide">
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
      <Field className="field-wide">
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
  wide = false,
}: {
  label: string;
  name: string;
  value: string;
  onChange: (value: string) => void;
  required?: boolean;
  wide?: boolean;
}) {
  return (
    <Field className={wide ? "field-wide" : ""}>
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
  wide = false,
}: {
  label: string;
  name: string;
  value: string;
  onChange: (value: string) => void;
  required?: boolean;
  wide?: boolean;
}) {
  return (
    <Field className={wide ? "field-wide" : ""}>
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
    <div className="stack">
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
                <td>{TOOL_FIELD_LABELS[field.field] ?? field.field}</td>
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

type MethodsTab = "methods" | "tools" | "transfer" | "withdraw";

/** Sections that a row action opens and moves focus to. */
type Panel = "publish-tool" | "transfer" | "withdraw";

const panelId = (panel: Panel) => `methods-${panel}`;

function Facts({
  items,
}: {
  items: { label: string; value: ReactNode; wide?: boolean }[];
}) {
  return (
    <dl className="def-grid">
      {items.map((item) => (
        <div className={item.wide ? "def-wide" : undefined} key={item.label}>
          <dt>{item.label}</dt>
          <dd>{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function Items({ values }: { values: string[] }) {
  if (values.length === 0) return "—";
  return (
    <ul className="detail-list">
      {values.map((value) => (
        <li key={value}>{value}</li>
      ))}
    </ul>
  );
}

function Chips({ values }: { values: string[] }) {
  if (values.length === 0) return "—";
  return (
    <span className="match-chips">
      {values.map((value) => (
        <span className="badge match-chip" key={value}>
          {value}
        </span>
      ))}
    </span>
  );
}

function MethodFacts({ card }: { card: MethodCard }) {
  return (
    <Facts
      items={[
        { label: "Purpose", value: card.purpose, wide: true },
        {
          label: "What the input looks like",
          value: card.inputShape,
          wide: true,
        },
        {
          label: "What stays the same",
          value: <Items values={card.preservedProperties} />,
        },
        { label: "Assumptions", value: <Items values={card.assumptions} /> },
        {
          label: "Fails when",
          value: <Items values={card.failureConditions} />,
        },
        { label: "Field names", value: <Chips values={card.fieldNames} /> },
      ]}
    />
  );
}

function TransferTimeline({
  transfers,
}: {
  transfers: MethodDetail["transfers"];
}) {
  return (
    <Timeline aria-label="Uses in another field" loop={false}>
      {transfers.map((transfer) => (
        <TimelineItem key={transfer.id} status="complete" value={transfer.id}>
          <TimelineMarker>
            <TransferIcon size={12} />
          </TimelineMarker>
          <TimelineConnector />
          <TimelineTitle>
            {transfer.sourceField} → {transfer.targetField}
          </TimelineTitle>
          <TimelineTime dateTime={transfer.createdAt}>
            {formatDateTime(transfer.createdAt)}
          </TimelineTime>
          <TimelineDescription>{transfer.whatChanged}</TimelineDescription>
          <div>
            <StatusBadge
              icon={transfer.outcome === "adapted" ? "check" : "x"}
              tone={transfer.outcome === "adapted" ? "success" : "danger"}
            >
              {outcomeItems.find((item) => item.value === transfer.outcome)
                ?.label ?? transfer.outcome}
            </StatusBadge>
          </div>
        </TimelineItem>
      ))}
    </Timeline>
  );
}

/** The citation carries three long IDs, so the full text is there to copy. */
function CitationLine({
  citation,
  title,
}: {
  citation: string;
  title: string;
}) {
  const [copied, setCopied] = useState(false);
  // Browsers offer no clipboard on plain http, so the text itself has to show.
  if (!navigator.clipboard) {
    return (
      <MetaItem icon={<BookIcon />}>
        <span className="muted">{citation}</span>
      </MetaItem>
    );
  }
  return (
    <div className="toolbar">
      <MetaItem icon={<BookIcon />}>
        <span title={citation}>{title}</span>
      </MetaItem>
      <Button
        type="button"
        onClick={() => {
          navigator.clipboard.writeText(citation).then(
            () => setCopied(true),
            () => setCopied(false),
          );
        }}
      >
        <CopyIcon />
        {copied ? "Citation copied" : "Copy citation"}
      </Button>
    </div>
  );
}

function MethodDetailPanel({ detail }: { detail: MethodDetail }) {
  const { card, revision, transfers } = detail;
  return (
    <div className="result-detail method-detail">
      <h3 className="sr-only">{revision.content.title}</h3>
      <CitationLine citation={detail.citation} title={revision.content.title} />
      {card?.withdrawnAt ? (
        <p className="banner banner-error" role="alert">
          Withdrawn: {card.withdrawalReason}
        </p>
      ) : null}
      <SafeTextView text={revision.content.body} />
      {card ? <MethodFacts card={card} /> : null}
      {transfers.length > 0 ? <TransferTimeline transfers={transfers} /> : null}
    </div>
  );
}

function ToolDetailPanel({ detail }: { detail: ToolDetail }) {
  const { forkComparison, forks, manifest, revision } = detail;
  return (
    <div className="result-detail method-detail">
      <h3 className="sr-only">{revision.content.title}</h3>
      <CitationLine citation={detail.citation} title={revision.content.title} />
      {manifest?.withdrawnAt ? (
        <p className="banner banner-error" role="alert">
          Withdrawn: {manifest.withdrawalReason}
        </p>
      ) : null}
      <SafeTextView text={revision.content.body} />
      {manifest ? (
        <Facts
          items={[
            { label: "Version number", value: <Mono>{manifest.version}</Mono> },
            {
              label: "Source code location",
              value: <Mono>{manifest.sourceRef}</Mono>,
            },
            {
              label: "Expected outputs",
              value: manifest.expectedOutputs,
              wide: true,
            },
            {
              label: "Requested permissions",
              value: <Items values={manifest.requestedPermissions} />,
            },
            {
              label: "Known limitations",
              value: <Items values={manifest.knownLimitations} />,
            },
            {
              label: "Worked example",
              value: manifest.workedExample,
              wide: true,
            },
            {
              label: "Check you can run (never run here)",
              value: <code>{manifest.runnableCheck}</code>,
              wide: true,
            },
          ]}
        />
      ) : null}
      {forkComparison ? <ComparisonTable comparison={forkComparison} /> : null}
      {forks.length > 0 ? (
        <MetaItem icon={<BranchIcon />}>
          <span className="muted">Copies: </span>
          {forks.map((fork) => `${fork.title} v${fork.version}`).join(", ")}
        </MetaItem>
      ) : null}
    </div>
  );
}

/** What the chosen method promises, beside the form that uses it. */
function ChosenMethod({ method }: { method: MethodListItem }) {
  return (
    <aside className="aside-panel chosen-method">
      <Section
        icon={<KindIcon kind="method" size={24} />}
        level={3}
        title={method.title}
      >
        <MetaRow>
          {method.withdrawn ? (
            <StatusBadge icon="x" tone="danger">
              withdrawn
            </StatusBadge>
          ) : (
            <VisibilityBadge visibility={method.visibility} />
          )}
          <DownstreamUses count={method.downstreamUseCount} />
        </MetaRow>
        {method.card ? (
          <Facts
            items={[
              { label: "Purpose", value: method.card.purpose, wide: true },
              {
                label: "What the input looks like",
                value: method.card.inputShape,
                wide: true,
              },
              {
                label: "Assumptions",
                value: <Items values={method.card.assumptions} />,
                wide: true,
              },
              {
                label: "Fails when",
                value: <Items values={method.card.failureConditions} />,
                wide: true,
              },
            ]}
          />
        ) : null}
      </Section>
    </aside>
  );
}

function DownstreamUses({ count }: { count: number }) {
  return (
    <MetaItem icon={<LinkIcon />}>
      {countOf(count, "use")} in later work
    </MetaItem>
  );
}

export function MethodsView({ projectId }: { projectId: string }) {
  const [tab, setTab] = useState<MethodsTab>("methods");
  // A new object each time, so asking for the same panel again still moves focus.
  const [target, setTarget] = useState<{ panel: Panel } | null>(null);
  // Remounts the publish form's disclosure open when a row asks for a fork.
  const [forkRequests, setForkRequests] = useState(0);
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

  useEffect(() => {
    if (target !== null) {
      document.getElementById(panelId(target.panel))?.focus();
    }
  }, [target]);

  function reveal(panel: Panel) {
    setTab(panel === "publish-tool" ? "tools" : panel);
    setTarget({ panel });
  }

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
    }, "Tool published. It is stored here and never run.");
  }

  function onTransfer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const sourceMethodRef = parseRefKey(xSourceKey);
    if (sourceMethodRef === null) {
      setError("Choose an original method.");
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
    }, "Saved.");
  }

  function onCompare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const leftRef = parseRefKey(leftKey);
    const rightRef = parseRefKey(rightKey);
    if (leftRef === null || rightRef === null) {
      setError("Choose two tool versions to compare.");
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
      setError("Choose a method or tool version to withdraw.");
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

  const withdrawnCount = methods.filter((method) => method.withdrawn).length;
  const downstreamUses = methods.reduce(
    (total, method) => total + method.downstreamUseCount,
    0,
  );
  const sourceMethod = methods.find(
    (method) => refKey(method.ref) === xSourceKey,
  );
  const withdrawMethod = methods.find((method) => refKey(method.ref) === wKey);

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
        icon={<KindIcon kind="method" size={40} />}
        title="Methods and tools"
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
          icon={<MethodIcon />}
          label="Methods"
          value={methods.length}
        />
        <StatTile icon={<ToolIcon />} label="Tools" value={tools.length} />
        <StatTile
          icon={<LinkIcon />}
          label="Uses in later work"
          value={downstreamUses}
        />
        <StatTile
          icon={<XIcon />}
          label="Withdrawn methods"
          tone={withdrawnCount > 0 ? "danger" : "neutral"}
          value={withdrawnCount}
        />
      </StatRow>

      <Tabs
        value={tab}
        onValueChange={(value) => {
          if (
            value === "methods" ||
            value === "tools" ||
            value === "transfer" ||
            value === "withdraw"
          ) {
            setTab(value);
          }
        }}
      >
        <TabsList className="icon-tabs" aria-label="Methods and tools">
          <TabsTab value="methods">
            <MethodIcon />
            Methods
            <Count value={methods.length} />
          </TabsTab>
          <TabsTab value="tools">
            <ToolIcon />
            Tools
            <Count value={tools.length} />
          </TabsTab>
          <TabsTab value="transfer">
            <TransferIcon />
            Use in another field
          </TabsTab>
          <TabsTab value="withdraw">
            <XIcon />
            Withdraw
          </TabsTab>
        </TabsList>

        <TabsPanel className="flow" value="methods">
          <Section
            count={methods.length}
            icon={<MethodIcon />}
            label="Reusable methods"
            title="Reusable methods"
          >
            {methods.length === 0 ? (
              <EmptyState icon={<MethodIcon />}>No methods yet.</EmptyState>
            ) : (
              <ul className="plain-list record-list">
                {methods.map((method) => (
                  <li className="result-row" key={method.ref.revisionId}>
                    <KindIcon kind="method" />
                    <div className="result-main">
                      <span className="item-title">{method.title}</span>
                      {method.card ? <p>{method.card.purpose}</p> : null}
                      <MetaRow>
                        {method.withdrawn ? (
                          <StatusBadge icon="x" tone="danger">
                            withdrawn
                          </StatusBadge>
                        ) : (
                          <VisibilityBadge visibility={method.visibility} />
                        )}
                        <DownstreamUses count={method.downstreamUseCount} />
                        <MetaItem icon={<ClockIcon />}>
                          <DateTime value={method.updatedAt} />
                        </MetaItem>
                      </MetaRow>
                    </div>
                    <div className="toolbar">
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
                        onClick={() => {
                          setXSourceKey(refKey(method.ref));
                          reveal("transfer");
                        }}
                      >
                        <TransferIcon />
                        Use in another field
                      </Button>
                      <Button
                        data-variant="destructive"
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          setWKind("method");
                          setWKey(refKey(method.ref));
                          reveal("withdraw");
                        }}
                      >
                        Withdraw
                      </Button>
                    </div>
                    {methodDetail !== null &&
                    sameRecord(methodDetail.revision.ref, method.ref) ? (
                      <MethodDetailPanel detail={methodDetail} />
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </Section>

          <section aria-label="Publish a method">
            <h2 className="sr-only">Publish a method</h2>
            <Disclosure icon={<PlusIcon />} title="Publish a method">
              <form
                className="form-grid method-form"
                onSubmit={onPublishMethod}
              >
                <TextField
                  label="Title"
                  name="methodTitle"
                  wide
                  required
                  value={mTitle}
                  onChange={setMTitle}
                />
                <LinesField
                  label="Body"
                  name="methodBody"
                  wide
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
                  label="What the input looks like"
                  name="inputShape"
                  required
                  value={mInputShape}
                  onChange={setMInputShape}
                />
                <LinesField
                  label="What stays the same (one per line)"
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
                  label="Fails when (one per line)"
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
                  <Button data-variant="solid" type="submit" disabled={busy}>
                    Publish method
                  </Button>
                </div>
              </form>
            </Disclosure>
          </section>
        </TabsPanel>

        <TabsPanel className="flow" value="tools">
          <Section
            count={tools.length}
            icon={<ToolIcon />}
            label="Tools"
            title="Tools"
          >
            <p className="banner banner-notice" role="note">
              {INERT_EXECUTION_NOTICE}
            </p>

            {tools.length === 0 ? (
              <EmptyState icon={<ToolIcon />}>No tools yet.</EmptyState>
            ) : (
              <ul className="plain-list record-list">
                {tools.map((tool) => (
                  <li className="result-row" key={tool.ref.revisionId}>
                    <KindIcon kind="tool" />
                    <div className="result-main">
                      <span className="item-title">{tool.title}</span>
                      <MetaRow>
                        <span className="badge">
                          <ShieldIcon size={12} />
                          stored only
                        </span>
                        <VisibilityBadge visibility={tool.visibility} />
                        <MetaItem icon={<ClockIcon />}>
                          <DateTime value={tool.updatedAt} />
                        </MetaItem>
                      </MetaRow>
                    </div>
                    <div className="toolbar">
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
                        onClick={() => {
                          setTForkKey(refKey(tool.ref));
                          setForkRequests((count) => count + 1);
                          reveal("publish-tool");
                        }}
                      >
                        <BranchIcon />
                        Make a copy
                      </Button>
                      <Button
                        data-variant="destructive"
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          setWKind("tool");
                          setWKey(refKey(tool.ref));
                          reveal("withdraw");
                        }}
                      >
                        Withdraw
                      </Button>
                    </div>
                    {toolDetail !== null &&
                    sameRecord(toolDetail.revision.ref, tool.ref) ? (
                      <ToolDetailPanel detail={toolDetail} />
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </Section>

          <Section
            icon={<BranchIcon />}
            label="Compare tool versions"
            title="Compare tool versions"
          >
            <form className="form-row" onSubmit={onCompare}>
              <RefSelect
                label="Left version"
                name="leftRef"
                value={leftKey}
                onChange={setLeftKey}
                options={toolOptions}
              />
              <RefSelect
                label="Right version"
                name="rightRef"
                value={rightKey}
                onChange={setRightKey}
                options={toolOptions}
              />
              <div className="filter-actions">
                <Button data-variant="solid" type="submit" disabled={busy}>
                  Compare
                </Button>
              </div>
            </form>
            {comparison ? <ComparisonTable comparison={comparison} /> : null}
          </Section>

          <section
            aria-label="Publish a tool"
            className="method-panel"
            id={panelId("publish-tool")}
            tabIndex={-1}
          >
            <h2 className="sr-only">Publish a tool</h2>
            <Disclosure
              defaultOpen={forkRequests > 0}
              icon={<PlusIcon />}
              key={forkRequests}
              title="Publish a tool"
            >
              <div className="stack">
                <p className="banner banner-notice" role="note">
                  {INERT_EXECUTION_NOTICE}
                </p>
                <form
                  className="form-grid method-form"
                  onSubmit={onPublishTool}
                >
                  <TextField
                    label="Title"
                    name="toolTitle"
                    required
                    value={tTitle}
                    onChange={setTTitle}
                  />
                  <TextField
                    label="Version number"
                    name="version"
                    required
                    value={tVersion}
                    onChange={setTVersion}
                  />
                  <LinesField
                    label="Body"
                    name="toolBody"
                    wide
                    required
                    value={tBody}
                    onChange={setTBody}
                  />
                  <TextField
                    label="Source code location"
                    name="sourceRef"
                    required
                    value={tSourceRef}
                    onChange={setTSourceRef}
                  />
                  <RefSelect
                    label="Copied from"
                    name="forkedFrom"
                    noneLabel="Not a copy"
                    value={tForkKey}
                    onChange={setTForkKey}
                    options={toolOptions}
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
                    label="Check you can run (stored, never run here)"
                    name="runnableCheck"
                    required
                    value={tCheck}
                    onChange={setTCheck}
                  />
                  <MetaFields
                    idPrefix="tool"
                    meta={tMeta}
                    setMeta={(patch) => setTMeta((c) => ({ ...c, ...patch }))}
                  />
                  <div className="form-row">
                    <Button data-variant="solid" type="submit" disabled={busy}>
                      Publish tool
                    </Button>
                  </div>
                </form>
              </div>
            </Disclosure>
          </section>
        </TabsPanel>

        <TabsPanel value="transfer">
          <div className={sourceMethod === undefined ? undefined : "split"}>
            <div
              className="method-panel"
              id={panelId("transfer")}
              tabIndex={-1}
            >
              <Section
                icon={<TransferIcon />}
                label="Use a method in another field"
                title="Use a method in another field"
              >
                <form className="form-grid method-form" onSubmit={onTransfer}>
                  <RefSelect
                    label="Original method"
                    name="sourceMethod"
                    value={xSourceKey}
                    onChange={setXSourceKey}
                    options={methodOptions}
                  />
                  <Field>
                    <FieldLabel>Outcome</FieldLabel>
                    <Select
                      items={outcomeItems}
                      value={xOutcome}
                      onValueChange={(value) => {
                        if (
                          value === "adapted" ||
                          value === "rejected_analogy"
                        ) {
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
                  <TextField
                    label="New title"
                    name="adaptedTitle"
                    wide
                    required
                    value={xTitle}
                    onChange={setXTitle}
                  />
                  <LinesField
                    label="New body"
                    name="adaptedBody"
                    wide
                    required
                    value={xBody}
                    onChange={setXBody}
                  />
                  <TextField
                    label="Original field"
                    name="sourceField"
                    required
                    value={xSourceField}
                    onChange={setXSourceField}
                  />
                  <TextField
                    label="New field"
                    name="targetField"
                    required
                    value={xTargetField}
                    onChange={setXTargetField}
                  />
                  <LinesField
                    label="What changed"
                    name="whatChanged"
                    required
                    value={xChanged}
                    onChange={setXChanged}
                  />
                  {xOutcome === "rejected_analogy" ? (
                    <LinesField
                      label="Why it doesn't work there"
                      name="analogyFailure"
                      wide
                      required
                      value={xFailure}
                      onChange={setXFailure}
                    />
                  ) : null}
                  <LinesField
                    label="What it achieved"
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
                    <Button data-variant="solid" type="submit" disabled={busy}>
                      Save
                    </Button>
                  </div>
                </form>
              </Section>
            </div>
            {sourceMethod === undefined ? null : (
              <ChosenMethod method={sourceMethod} />
            )}
          </div>
        </TabsPanel>

        <TabsPanel value="withdraw">
          <div className={withdrawMethod === undefined ? undefined : "split"}>
            <div
              className="method-panel"
              id={panelId("withdraw")}
              tabIndex={-1}
            >
              <Section
                icon={<AlertIcon />}
                label="Withdraw a faulty method or tool"
                title="Withdraw a faulty method or tool"
              >
                <form className="form-stack" onSubmit={onWithdraw}>
                  <RefSelect
                    label={
                      wKind === "method" ? "Method version" : "Tool version"
                    }
                    name="withdrawRef"
                    value={wKey}
                    onChange={setWKey}
                    options={wKind === "method" ? methodOptions : toolOptions}
                  />
                  <div className="form-row">
                    <Button
                      aria-pressed={wKind === "method"}
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setWKind("method");
                        setWKey("");
                      }}
                    >
                      <MethodIcon />
                      Method
                    </Button>
                    <Button
                      aria-pressed={wKind === "tool"}
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setWKind("tool");
                        setWKey("");
                      }}
                    >
                      <ToolIcon />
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
                    <Button
                      data-variant="destructive"
                      type="submit"
                      disabled={busy}
                    >
                      Withdraw
                    </Button>
                  </div>
                </form>
                {withdrawResult ? (
                  <div className="banner stack" role="status">
                    <p>
                      Withdrawn {withdrawResult.kind}{" "}
                      <Mono>{withdrawResult.ref.revisionId}</Mono>
                      {withdrawResult.withdrawnAt ? (
                        <>
                          {" "}
                          at <DateTime value={withdrawResult.withdrawnAt} />
                        </>
                      ) : null}
                      .
                    </p>
                    {withdrawResult.affectedRevisionRefs.length > 0 ? (
                      <>
                        <p>Later work that uses this:</p>
                        <ul className="plain-list">
                          {withdrawResult.affectedRevisionRefs.map((ref) => (
                            <li key={refKey(ref)}>
                              <code>
                                server {ref.originId} · record {ref.recordId} ·
                                version {ref.revisionId}
                              </code>
                            </li>
                          ))}
                        </ul>
                      </>
                    ) : (
                      <p className="muted">Nothing else uses this.</p>
                    )}
                  </div>
                ) : null}
              </Section>
            </div>
            {withdrawMethod === undefined ? null : (
              <ChosenMethod method={withdrawMethod} />
            )}
          </div>
        </TabsPanel>
      </Tabs>
    </>
  );
}
