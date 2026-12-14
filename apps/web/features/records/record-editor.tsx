"use client";

import type {
  Provenance,
  RecordContent,
  RecordRevision,
  Relation,
  ReuseTerms,
  RevisionRef,
} from "@furtherwork/contracts";
import { Button } from "@ui-sdk/react/button";
import { Checkbox } from "@ui-sdk/react/checkbox";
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
import type { ChangeEvent, FormEvent } from "react";
import { useRef, useState } from "react";
import { KindBadge, StatusBadge } from "../../components/badges";
import { IconButton } from "../../components/icon-button";
import {
  BookIcon,
  LinkIcon,
  PaperclipIcon,
  PencilIcon,
  PlusIcon,
  ShieldIcon,
  TrashIcon,
} from "../../components/icons";
import { KindIcon, kindGlyph } from "../../components/kind-icon";
import { MetaItem, MetaRow } from "../../components/meta";
import { Mono } from "../../components/mono";
import { Section } from "../../components/section";
import { errorMessage } from "../account/api";
import type { RevisionAttachment } from "./api";
import {
  createRecord,
  formatBytes,
  kindLabel,
  newOperationId,
  relationLabel,
  reuseLabel,
  reviseRecord,
  shortSha,
  uploadAttachment,
  VersionConflictError,
} from "./api";
import type { EditableRevisionSnapshot } from "./diff";
import { compareDraftWithServer } from "./diff";
import { isSafeHttpUrl } from "./safe-text";
import "./views-a.css";

export type EditorKind =
  | "question"
  | "assumption"
  | "attempt"
  | "evidence"
  | "result"
  | "gap"
  | "proposal"
  | "method";

type AttemptOutcome = "succeeded" | "failed" | "inconclusive";
type EvidenceBasis = "observation" | "worked_example" | "dataset" | "proof";
type Visibility = "public" | "private";
type ReuseValue =
  | "CC-BY-4.0"
  | "CC0-1.0"
  | "MIT"
  | "no_reuse_granted"
  | "custom";

type SourceDraft = {
  id: string;
  citation: string;
  url: string;
  restricted: boolean;
  sha256: string | null;
};

type AttachedState = {
  id: string;
  attachment: RevisionAttachment;
  uploadToken?: string;
};

function emptySource(): SourceDraft {
  return {
    id: newOperationId(),
    citation: "",
    url: "",
    restricted: false,
    sha256: null,
  };
}

export type RecordEditorProps =
  | {
      mode: "create";
      projectId: string;
      initialKind?: EditorKind;
      linkTo?: { ref: RevisionRef; relation: Relation };
      onCreated: (ref: RevisionRef) => void;
      onCancel?: () => void;
    }
  | {
      mode: "revise";
      projectId: string;
      record: RecordRevision;
      initialAttachments?: RevisionAttachment[];
      onSaved: (revision: RecordRevision) => void;
      onCancel?: () => void;
    };

const kindItems = [
  { value: "question", label: "Question" },
  { value: "assumption", label: "Assumption" },
  { value: "attempt", label: "Attempt" },
  { value: "evidence", label: "Evidence" },
  { value: "result", label: "Result" },
  { value: "gap", label: "Gap" },
  { value: "proposal", label: "Proposal" },
  { value: "method", label: "Method" },
];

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
  { value: "succeeded", label: "Succeeded" },
  { value: "failed", label: "Failed" },
  { value: "inconclusive", label: "Inconclusive" },
];

const basisItems = [
  { value: "observation", label: "Observation" },
  { value: "worked_example", label: "Worked example" },
  { value: "dataset", label: "Dataset" },
  { value: "proof", label: "Proof" },
];

const listFieldsByKind: Record<
  EditorKind,
  Array<{ key: string; label: string }>
> = {
  question: [
    { key: "answerCriteria", label: "Answer criteria (one per line)" },
  ],
  assumption: [
    { key: "falsifiedBy", label: "What would prove this wrong (one per line)" },
  ],
  attempt: [{ key: "observations", label: "Observations (one per line)" }],
  evidence: [{ key: "limitations", label: "Limitations (one per line)" }],
  result: [
    { key: "uncertainty", label: "What is still uncertain (one per line)" },
  ],
  gap: [{ key: "resolvedWhen", label: "Answered when (one per line)" }],
  proposal: [],
  method: [
    { key: "inputs", label: "Inputs (one per line)" },
    { key: "preserves", label: "What stays the same (one per line)" },
    { key: "assumptions", label: "Assumptions (one per line)" },
    { key: "failsWhen", label: "Fails when (one per line)" },
  ],
};

function splitLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function isEditorKind(value: string): value is EditorKind {
  return kindItems.some((item) => item.value === value);
}

function reuseValueFrom(terms: ReuseTerms): ReuseValue {
  if (terms.type === "license") return terms.spdxId as ReuseValue;
  if (terms.type === "custom") return "custom";
  return "no_reuse_granted";
}

function sourcesFromRevision(revision: RecordRevision): SourceDraft[] {
  return revision.provenance.sources.map((source) => ({
    id: newOperationId(),
    citation: source.citation,
    url: source.retrieval?.url ?? "",
    restricted: source.retrieval?.sha256 === null,
    sha256: source.retrieval?.sha256 ?? null,
  }));
}

function snapshotFromRevision(
  revision: RecordRevision,
): EditableRevisionSnapshot {
  return {
    title: revision.content.title,
    body: revision.content.body,
    visibility: revision.visibility,
    sources: revision.provenance.sources.map((source) =>
      source.retrieval !== undefined
        ? { citation: source.citation, url: source.retrieval.url }
        : { citation: source.citation },
    ),
  };
}

function listTextFromRevision(
  revision: RecordRevision,
): Record<string, string> {
  const details = (revision.content.details ?? {}) as Record<string, unknown>;
  const get = (key: string): string => {
    const value = details[key];
    return Array.isArray(value) ? value.join("\n") : "";
  };
  return {
    answerCriteria: get("answerCriteria"),
    falsifiedBy: get("falsifiedBy"),
    observations: get("observations"),
    limitations: get("limitations"),
    uncertainty: get("uncertainty"),
    resolvedWhen: get("resolvedWhen"),
    inputs: get("inputs"),
    preserves: get("preserves"),
    assumptions: get("assumptions"),
    failsWhen: get("failsWhen"),
  };
}

export function RecordEditor(props: RecordEditorProps) {
  const initial = props.mode === "revise" ? props.record : null;

  const [kind, setKind] = useState<EditorKind>(
    initial?.content.kind !== undefined && isEditorKind(initial.content.kind)
      ? initial.content.kind
      : props.mode === "create"
        ? (props.initialKind ?? "question")
        : "question",
  );
  const [title, setTitle] = useState(initial?.content.title ?? "");
  const [body, setBody] = useState(initial?.content.body ?? "");
  const [visibility, setVisibility] = useState<Visibility>(
    initial?.visibility ?? "private",
  );
  const [reuseValue, setReuseValue] = useState<ReuseValue>(
    initial ? reuseValueFrom(initial.reuseTerms) : "CC-BY-4.0",
  );
  const [customTerms, setCustomTerms] = useState(
    initial?.reuseTerms.type === "custom" ? initial.reuseTerms.terms : "",
  );
  const [provenanceNote, setProvenanceNote] = useState(
    initial?.provenance.note ?? "",
  );
  const [sources, setSources] = useState<SourceDraft[]>(
    initial ? sourcesFromRevision(initial) : [emptySource()],
  );
  const initialDetails = initial?.content.details as
    | Record<string, unknown>
    | undefined;
  const [outcome, setOutcome] = useState<AttemptOutcome>(() =>
    initialDetails?.outcome === "succeeded" ||
    initialDetails?.outcome === "failed" ||
    initialDetails?.outcome === "inconclusive"
      ? initialDetails.outcome
      : "inconclusive",
  );
  const [basis, setBasis] = useState<EvidenceBasis>(() =>
    initialDetails?.basis === "observation" ||
    initialDetails?.basis === "worked_example" ||
    initialDetails?.basis === "dataset" ||
    initialDetails?.basis === "proof"
      ? initialDetails.basis
      : "observation",
  );
  const [scope, setScope] = useState(() =>
    typeof initialDetails?.scope === "string" ? initialDetails.scope : "",
  );
  const [procedure, setProcedure] = useState(() =>
    typeof initialDetails?.procedure === "string"
      ? initialDetails.procedure
      : "",
  );
  const [testText, setTestText] = useState(() =>
    typeof initialDetails?.test === "string" ? initialDetails.test : "",
  );
  const [costEstimate, setCostEstimate] = useState(() =>
    typeof initialDetails?.costEstimate === "string"
      ? initialDetails.costEstimate
      : "",
  );
  const [listText, setListText] = useState<Record<string, string>>(
    initial ? listTextFromRevision(initial) : {},
  );
  const [attached, setAttached] = useState<AttachedState[]>(
    props.mode === "revise"
      ? (props.initialAttachments ?? []).map((attachment) => ({
          id: newOperationId(),
          attachment,
        }))
      : [],
  );
  const [baseRevisionId, setBaseRevisionId] = useState(
    initial?.ref.revisionId ?? "",
  );

  const [busy, setBusy] = useState(false);
  const [uploadBusy, setUploadBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<RecordRevision | null>(null);
  const operationIdRef = useRef<string>(newOperationId());

  // Seed kind-specific fields from a revision (used on load-latest after conflict).
  function applyRevision(revision: RecordRevision) {
    setTitle(revision.content.title);
    setBody(revision.content.body);
    setVisibility(revision.visibility);
    setReuseValue(reuseValueFrom(revision.reuseTerms));
    setCustomTerms(
      revision.reuseTerms.type === "custom" ? revision.reuseTerms.terms : "",
    );
    setProvenanceNote(revision.provenance.note ?? "");
    setSources(
      revision.provenance.sources.length > 0
        ? sourcesFromRevision(revision)
        : [emptySource()],
    );
    setListText(listTextFromRevision(revision));
    const details = revision.content.details as
      | Record<string, unknown>
      | undefined;
    if (details !== undefined) {
      if (typeof details.scope === "string") setScope(details.scope);
      if (typeof details.procedure === "string")
        setProcedure(details.procedure);
      if (typeof details.test === "string") setTestText(details.test);
      if (typeof details.costEstimate === "string") {
        setCostEstimate(details.costEstimate);
      }
      if (
        details.outcome === "succeeded" ||
        details.outcome === "failed" ||
        details.outcome === "inconclusive"
      ) {
        setOutcome(details.outcome);
      }
      if (
        details.basis === "observation" ||
        details.basis === "worked_example" ||
        details.basis === "dataset" ||
        details.basis === "proof"
      ) {
        setBasis(details.basis);
      }
    }
    setBaseRevisionId(revision.ref.revisionId);
  }

  function lines(key: string): string[] {
    return splitLines(listText[key] ?? "");
  }

  function buildContent(): RecordContent {
    const base = { title: title.trim(), body: body.trim() };
    switch (kind) {
      case "question": {
        const answerCriteria = lines("answerCriteria");
        return {
          kind,
          ...base,
          ...(answerCriteria.length > 0 ? { details: { answerCriteria } } : {}),
        };
      }
      case "assumption": {
        const falsifiedBy = lines("falsifiedBy");
        const scopeText = scope.trim();
        const details = {
          ...(scopeText.length > 0 ? { scope: scopeText } : {}),
          ...(falsifiedBy.length > 0 ? { falsifiedBy } : {}),
        };
        return {
          kind,
          ...base,
          ...(Object.keys(details).length > 0 ? { details } : {}),
        };
      }
      case "attempt": {
        const observations = lines("observations");
        const procedureText = procedure.trim();
        return {
          kind,
          ...base,
          details: {
            outcome,
            ...(procedureText.length > 0 ? { procedure: procedureText } : {}),
            ...(observations.length > 0 ? { observations } : {}),
          },
        };
      }
      case "evidence": {
        const limitations = lines("limitations");
        const procedureText = procedure.trim();
        return {
          kind,
          ...base,
          details: {
            basis,
            ...(procedureText.length > 0 ? { procedure: procedureText } : {}),
            ...(limitations.length > 0 ? { limitations } : {}),
          },
        };
      }
      case "result": {
        const uncertainty = lines("uncertainty");
        const scopeText = scope.trim();
        const details = {
          ...(scopeText.length > 0 ? { scope: scopeText } : {}),
          ...(uncertainty.length > 0 ? { uncertainty } : {}),
        };
        return {
          kind,
          ...base,
          ...(Object.keys(details).length > 0 ? { details } : {}),
        };
      }
      case "gap": {
        const resolvedWhen = lines("resolvedWhen");
        return {
          kind,
          ...base,
          ...(resolvedWhen.length > 0 ? { details: { resolvedWhen } } : {}),
        };
      }
      case "proposal": {
        const test = testText.trim();
        const cost = costEstimate.trim();
        const details = {
          ...(test.length > 0 ? { test } : {}),
          ...(cost.length > 0 ? { costEstimate: cost } : {}),
        };
        return {
          kind,
          ...base,
          ...(Object.keys(details).length > 0 ? { details } : {}),
        };
      }
      case "method": {
        const inputs = lines("inputs");
        const preserves = lines("preserves");
        const assumptions = lines("assumptions");
        const failsWhen = lines("failsWhen");
        const details = {
          ...(inputs.length > 0 ? { inputs } : {}),
          ...(preserves.length > 0 ? { preserves } : {}),
          ...(assumptions.length > 0 ? { assumptions } : {}),
          ...(failsWhen.length > 0 ? { failsWhen } : {}),
        };
        return {
          kind,
          ...base,
          ...(Object.keys(details).length > 0 ? { details } : {}),
        };
      }
    }
  }

  function buildReuseTerms(): ReuseTerms {
    if (reuseValue === "no_reuse_granted") return { type: "no_reuse_granted" };
    if (reuseValue === "custom") {
      return { type: "custom", terms: customTerms.trim() || "Custom terms" };
    }
    return { type: "license", spdxId: reuseValue };
  }

  function buildProvenance(): Provenance {
    const now = new Date().toISOString();
    const built = sources
      .filter((source) => source.citation.trim().length > 0)
      .map((source) => {
        const url = source.url.trim();
        if (url.length === 0) {
          return { citation: source.citation.trim() };
        }
        return {
          citation: source.citation.trim(),
          retrieval: {
            url,
            retrievedAt: now,
            sha256: source.restricted ? null : source.sha256,
          },
        };
      });
    const note = provenanceNote.trim();
    return {
      sources: built,
      ...(note.length > 0 ? { note } : {}),
    };
  }

  function draftSnapshot(): EditableRevisionSnapshot {
    return {
      title: title.trim(),
      body,
      visibility,
      sources: sources
        .filter((source) => source.citation.trim().length > 0)
        .map((source) =>
          source.url.trim().length > 0
            ? { citation: source.citation.trim(), url: source.url.trim() }
            : { citation: source.citation.trim() },
        ),
    };
  }

  function validate(): string | null {
    if (title.trim().length === 0) return "Title is required.";
    if (body.trim().length === 0) return "Body is required.";
    if (reuseValue === "custom" && customTerms.trim().length === 0) {
      return "Custom reuse terms are required.";
    }
    for (const source of sources) {
      const url = source.url.trim();
      if (url.length > 0 && !isSafeHttpUrl(url)) {
        return "A source URL must be a valid http(s) URL, or left blank.";
      }
    }
    return null;
  }

  async function submit(override?: {
    baseRevisionId?: string;
    operationId?: string;
  }) {
    const validationError = validate();
    if (validationError !== null) {
      setError(validationError);
      return;
    }
    const operationId = override?.operationId ?? operationIdRef.current;
    setBusy(true);
    setError(null);
    try {
      const content = buildContent();
      const reuseTerms = buildReuseTerms();
      const provenance = buildProvenance();
      const attachments = attached.map((entry) =>
        entry.uploadToken !== undefined
          ? { ...entry.attachment, uploadToken: entry.uploadToken }
          : { ...entry.attachment },
      );
      if (props.mode === "create") {
        const result = await createRecord(props.projectId, {
          operationId,
          content,
          visibility,
          reuseTerms,
          provenance,
          ...(props.linkTo !== undefined
            ? {
                links: [
                  { to: props.linkTo.ref, relation: props.linkTo.relation },
                ],
              }
            : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
        });
        operationIdRef.current = newOperationId();
        props.onCreated(result.revision.ref);
      } else {
        const result = await reviseRecord(props.record.ref.recordId, {
          operationId,
          projectId: props.projectId,
          baseRevisionId: override?.baseRevisionId ?? baseRevisionId,
          content,
          visibility,
          reuseTerms,
          provenance,
          ...(attachments.length > 0 ? { attachments } : {}),
        });
        operationIdRef.current = newOperationId();
        setConflict(null);
        props.onSaved(result.revision);
      }
    } catch (submitError) {
      if (submitError instanceof VersionConflictError) {
        // Preserve the draft exactly as typed; only record the conflict.
        setConflict(submitError.current);
        setError(submitError.message);
      } else {
        setError(errorMessage(submitError));
      }
    } finally {
      setBusy(false);
    }
  }

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void submit();
  }

  function retryAgainstLatest() {
    if (conflict === null) return;
    const latestBase = conflict.ref.revisionId;
    const freshOperation = newOperationId();
    operationIdRef.current = freshOperation;
    setBaseRevisionId(latestBase);
    setConflict(null);
    void submit({ baseRevisionId: latestBase, operationId: freshOperation });
  }

  function loadLatest() {
    if (conflict === null) return;
    applyRevision(conflict);
    setConflict(null);
    setError(null);
    operationIdRef.current = newOperationId();
  }

  async function onFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file === undefined) return;
    setUploadBusy(true);
    setError(null);
    try {
      const { attachment, uploadToken } = await uploadAttachment(
        props.projectId,
        file,
      );
      setAttached((current) => [
        ...current,
        { id: newOperationId(), attachment, uploadToken },
      ]);
    } catch (uploadError) {
      setError(errorMessage(uploadError));
    } finally {
      setUploadBusy(false);
    }
  }

  function updateSource(index: number, patch: Partial<SourceDraft>) {
    setSources((current) =>
      current.map((source, i) =>
        i === index ? { ...source, ...patch } : source,
      ),
    );
  }

  const comparison =
    conflict !== null
      ? compareDraftWithServer(snapshotFromRevision(conflict), draftSnapshot())
      : null;
  const annotatedBodyLines = (() => {
    if (comparison === null) return [];
    const seen = new Map<string, number>();
    return comparison.bodyLines.map((line) => {
      const base = `${line.kind}:${line.text}`;
      const count = seen.get(base) ?? 0;
      seen.set(base, count + 1);
      return { line, key: count === 0 ? base : `${base}-${count}` };
    });
  })();

  const KindGlyph = kindGlyph(kind);

  return (
    <form className="form-stack editor-form" onSubmit={onSubmit}>
      {error ? (
        <p className="banner banner-error" role="alert">
          {error}
        </p>
      ) : null}

      {conflict !== null && comparison !== null ? (
        <section
          className="banner banner-error"
          aria-label="Someone else changed this"
        >
          <h3>Someone else changed this</h3>
          <p>
            Your draft is saved below. The latest version is by{" "}
            {conflict.contributors
              .map((contributor) => contributor.displayName)
              .join(", ")}
            .
          </p>
          {comparison.fields.length > 0 ? (
            <div className="table-wrap">
              <table className="data">
                <thead>
                  <tr>
                    <th scope="col">Field</th>
                    <th scope="col">Latest</th>
                    <th scope="col">Your draft</th>
                  </tr>
                </thead>
                <tbody>
                  {comparison.fields.map((field) => (
                    <tr key={field.field}>
                      <td>{field.field}</td>
                      <td className="diff-server">{field.server || "—"}</td>
                      <td className="diff-draft">{field.draft || "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
          {comparison.bodyLines.some((line) => line.kind !== "same") ? (
            <div>
              <h4>Body changes</h4>
              <ol className="diff-lines">
                {annotatedBodyLines.map((entry) => (
                  <li
                    key={entry.key}
                    className={
                      entry.line.kind === "added"
                        ? "diff-added"
                        : entry.line.kind === "removed"
                          ? "diff-removed"
                          : "diff-same"
                    }
                  >
                    <span aria-hidden="true">
                      {entry.line.kind === "added"
                        ? "+"
                        : entry.line.kind === "removed"
                          ? "−"
                          : " "}
                    </span>{" "}
                    {entry.line.text}
                  </li>
                ))}
              </ol>
            </div>
          ) : null}
          <div className="form-row">
            <Button
              data-variant="solid"
              type="button"
              disabled={busy}
              onClick={retryAgainstLatest}
            >
              Save my draft as the newest version
            </Button>
            <Button type="button" disabled={busy} onClick={loadLatest}>
              Discard my draft and load the latest
            </Button>
          </div>
        </section>
      ) : null}

      <div className="editor-layout">
        <div className="editor-column">
          <Section icon={<PencilIcon />} level={3} title="Content">
            {props.mode === "create" ? (
              <div className="editor-kind">
                <KindIcon kind={kind} />
                <Field>
                  <FieldLabel>Kind</FieldLabel>
                  <Select
                    items={kindItems}
                    value={kind}
                    onValueChange={(value) => {
                      if (value !== null && isEditorKind(value)) setKind(value);
                    }}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {kindItems.map((item) => (
                        <SelectItem key={item.value} value={item.value}>
                          {item.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
              </div>
            ) : (
              <p>
                <span className="muted">Kind: </span>
                <KindBadge kind={kind} />
              </p>
            )}

            {props.mode === "create" && props.linkTo !== undefined ? (
              <MetaRow>
                <MetaItem icon={<LinkIcon />}>
                  Linked to the current version (
                  {relationLabel(props.linkTo.relation)}).
                </MetaItem>
              </MetaRow>
            ) : null}

            <Field>
              <FieldLabel>Title</FieldLabel>
              <Input
                name="title"
                required
                value={title}
                onValueChange={setTitle}
              />
            </Field>

            <Field>
              <FieldLabel>Body</FieldLabel>
              <Textarea
                name="body"
                required
                rows={10}
                value={body}
                onValueChange={setBody}
              />
            </Field>
          </Section>

          <Section
            icon={<KindGlyph />}
            level={3}
            title={`${kindLabel(kind)} details`}
          >
            {kind === "attempt" ? (
              <>
                <Field>
                  <FieldLabel>Outcome</FieldLabel>
                  <Select
                    items={outcomeItems}
                    value={outcome}
                    onValueChange={(value) => {
                      if (
                        value === "succeeded" ||
                        value === "failed" ||
                        value === "inconclusive"
                      ) {
                        setOutcome(value);
                      }
                    }}
                  >
                    <SelectTrigger>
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
                <Field>
                  <FieldLabel>Procedure (optional)</FieldLabel>
                  <Textarea
                    name="procedure"
                    rows={4}
                    value={procedure}
                    onValueChange={setProcedure}
                  />
                </Field>
              </>
            ) : null}

            {kind === "evidence" ? (
              <>
                <Field>
                  <FieldLabel>Type of evidence</FieldLabel>
                  <Select
                    items={basisItems}
                    value={basis}
                    onValueChange={(value) => {
                      if (
                        value === "observation" ||
                        value === "worked_example" ||
                        value === "dataset" ||
                        value === "proof"
                      ) {
                        setBasis(value);
                      }
                    }}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {basisItems.map((item) => (
                        <SelectItem key={item.value} value={item.value}>
                          {item.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
                <Field>
                  <FieldLabel>Procedure (optional)</FieldLabel>
                  <Textarea
                    name="procedure"
                    rows={4}
                    value={procedure}
                    onValueChange={setProcedure}
                  />
                </Field>
              </>
            ) : null}

            {kind === "assumption" || kind === "result" ? (
              <Field>
                <FieldLabel>What this covers (optional)</FieldLabel>
                <Input name="scope" value={scope} onValueChange={setScope} />
              </Field>
            ) : null}

            {kind === "proposal" ? (
              <>
                <Field>
                  <FieldLabel>Test (optional)</FieldLabel>
                  <Textarea
                    name="test"
                    rows={3}
                    value={testText}
                    onValueChange={setTestText}
                  />
                </Field>
                <Field>
                  <FieldLabel>Cost estimate (optional)</FieldLabel>
                  <Input
                    name="costEstimate"
                    value={costEstimate}
                    onValueChange={setCostEstimate}
                  />
                </Field>
              </>
            ) : null}

            {listFieldsByKind[kind].map((field) => (
              <Field key={field.key}>
                <FieldLabel>{field.label}</FieldLabel>
                <Textarea
                  name={field.key}
                  rows={3}
                  value={listText[field.key] ?? ""}
                  onValueChange={(value) =>
                    setListText((current) => ({
                      ...current,
                      [field.key]: value,
                    }))
                  }
                />
              </Field>
            ))}
          </Section>

          <Section
            icon={<BookIcon />}
            label="Sources"
            level={3}
            title="Sources"
          >
            {sources.map((source, index) => (
              <div className="source-row" key={source.id}>
                <div className="form-grid">
                  <Field>
                    <FieldLabel>Citation</FieldLabel>
                    <Input
                      name={`citation-${index}`}
                      value={source.citation}
                      onValueChange={(value) =>
                        updateSource(index, { citation: value })
                      }
                      placeholder="Book, paper, page or section"
                    />
                  </Field>
                  <Field>
                    <FieldLabel>URL (optional)</FieldLabel>
                    <Input
                      name={`sourceUrl-${index}`}
                      type="url"
                      value={source.url}
                      onValueChange={(value) =>
                        updateSource(index, { url: value })
                      }
                      placeholder="https://…"
                    />
                  </Field>
                </div>
                <div className="source-foot">
                  <Field>
                    <Checkbox
                      checked={source.restricted}
                      onCheckedChange={(checked) =>
                        updateSource(index, { restricted: checked === true })
                      }
                    />
                    <FieldLabel>
                      Restricted source. Say where it is, but don't copy the
                      file.
                    </FieldLabel>
                  </Field>
                  <IconButton
                    disabled={sources.length <= 1}
                    label="Remove source"
                    onClick={() =>
                      setSources((current) =>
                        current.filter((_, i) => i !== index),
                      )
                    }
                    tone="danger"
                  >
                    <TrashIcon />
                  </IconButton>
                </div>
                {source.restricted ? (
                  <p>
                    <StatusBadge>Restricted, not copied</StatusBadge>
                  </p>
                ) : null}
              </div>
            ))}
            <div>
              <Button
                type="button"
                onClick={() =>
                  setSources((current) => [...current, emptySource()])
                }
              >
                <PlusIcon />
                Add source
              </Button>
            </div>
            <Field>
              <FieldLabel>Where this came from (optional)</FieldLabel>
              <Textarea
                name="provenanceNote"
                rows={2}
                value={provenanceNote}
                onValueChange={setProvenanceNote}
              />
            </Field>
          </Section>
        </div>

        <div className="editor-column">
          <Section icon={<ShieldIcon />} level={3} title="Sharing">
            <Field>
              <FieldLabel>Visibility</FieldLabel>
              <Select
                items={visibilityItems}
                value={visibility}
                onValueChange={(value) => {
                  if (value === "public" || value === "private")
                    setVisibility(value);
                }}
              >
                <SelectTrigger>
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
                value={reuseValue}
                onValueChange={(value) => {
                  if (
                    value === "CC-BY-4.0" ||
                    value === "CC0-1.0" ||
                    value === "MIT" ||
                    value === "no_reuse_granted" ||
                    value === "custom"
                  ) {
                    setReuseValue(value);
                  }
                }}
              >
                <SelectTrigger>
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
            {reuseValue === "custom" ? (
              <Field>
                <FieldLabel>Custom terms</FieldLabel>
                <Textarea
                  name="customTerms"
                  required
                  rows={3}
                  value={customTerms}
                  onValueChange={setCustomTerms}
                />
              </Field>
            ) : null}
            <p className="muted">
              Current choice: {reuseLabel(buildReuseTerms())}
            </p>
          </Section>

          <Section
            count={attached.length}
            icon={<PaperclipIcon />}
            label="Attachments"
            level={3}
            title="Attachments"
          >
            {attached.length === 0 ? (
              <p className="muted">No attachments.</p>
            ) : (
              <ul className="plain-list">
                {attached.map((entry, index) => (
                  <li className="editor-file" key={entry.id}>
                    <PaperclipIcon />
                    <div>
                      <p>{entry.attachment.name}</p>
                      <MetaRow>
                        <span>{formatBytes(entry.attachment.sizeBytes)}</span>
                        <Mono title={entry.attachment.sha256}>
                          {shortSha(entry.attachment.sha256)}
                        </Mono>
                      </MetaRow>
                    </div>
                    <IconButton
                      label="Remove"
                      onClick={() =>
                        setAttached((current) =>
                          current.filter((_, i) => i !== index),
                        )
                      }
                      tone="danger"
                    >
                      <TrashIcon />
                    </IconButton>
                  </li>
                ))}
              </ul>
            )}
            <Field>
              <FieldLabel>Upload attachment</FieldLabel>
              <input
                aria-label="Upload attachment"
                disabled={uploadBusy}
                name="attachmentFile"
                onChange={(event) => void onFileChange(event)}
                type="file"
              />
            </Field>
            {uploadBusy ? <p className="muted">Uploading…</p> : null}
          </Section>
        </div>
      </div>

      <div className="form-row editor-actions">
        <Button data-variant="solid" type="submit" disabled={busy}>
          {props.mode === "create" ? "Create record" : "Save version"}
        </Button>
        {props.onCancel !== undefined ? (
          <Button type="button" disabled={busy} onClick={props.onCancel}>
            Cancel
          </Button>
        ) : null}
      </div>
    </form>
  );
}
