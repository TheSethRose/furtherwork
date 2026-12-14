"use client";

import type { RecordKind } from "@furtherwork/contracts";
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
import { Switch, SwitchThumb } from "@ui-sdk/react/switch";
import { Textarea } from "@ui-sdk/react/textarea";
import Link from "next/link";
import type { FormEvent } from "react";
import { useCallback, useEffect, useState } from "react";
import type { VisibleProject } from "../account/api";
import { errorMessage, listProjects } from "../account/api";
import type {
  PriorWorkSuggestion,
  QuerySuggestion,
  SearchFilters,
  SearchResultItem,
  SearchResults,
} from "./api";
import {
  recordSearchFeedback,
  revisionPath,
  search,
  shortId,
  suggestPriorWork,
} from "./api";

const kindItems: { value: RecordKind | ""; label: string }[] = [
  { value: "", label: "Every kind" },
  { value: "question", label: "Question" },
  { value: "assumption", label: "Assumption" },
  { value: "gap", label: "Gap" },
  { value: "proposal", label: "Proposal" },
  { value: "attempt", label: "Attempt" },
  { value: "evidence", label: "Evidence" },
  { value: "method", label: "Method" },
  { value: "tool", label: "Tool" },
  { value: "result", label: "Result" },
  { value: "review", label: "Review" },
];

const limitItems = [
  { value: "10", label: "10" },
  { value: "20", label: "20" },
  { value: "50", label: "50" },
];

const defaultFilters: SearchFilters = {
  projectId: "",
  kind: "",
  includeWithdrawn: true,
  limit: 20,
};

function MatchBadges({ item }: { item: SearchResultItem }) {
  const { explanation } = item;
  const groups: [string, string[]][] = [
    ["purpose", explanation.matchedPurposeTerms],
    ["constraints", explanation.matchedConstraints],
    ["vocabulary", explanation.matchedVocabulary],
  ];
  return (
    <div>
      <p className="muted">{explanation.summary}</p>
      {groups.map(([label, values]) =>
        values.length === 0 ? null : (
          <span key={label} className="badge">
            {label}: {values.slice(0, 3).join(", ")}
          </span>
        ),
      )}
      {explanation.matchedFailureWarnings.length === 0 ? null : (
        <span className="badge">
          failure: {explanation.matchedFailureWarnings[0]}
        </span>
      )}
    </div>
  );
}

export function SearchView() {
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [projects, setProjects] = useState<VisibleProject[]>([]);
  const [query, setQuery] = useState("");
  const [filters, setFilters] = useState<SearchFilters>(defaultFilters);
  const [applied, setApplied] = useState<SearchFilters>(defaultFilters);
  const [results, setResults] = useState<SearchResults | null>(null);
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [page, setPage] = useState(0);
  const [reported, setReported] = useState<Record<string, true>>({});

  const [draftTitle, setDraftTitle] = useState("");
  const [draftPurpose, setDraftPurpose] = useState("");
  const [draftConstraints, setDraftConstraints] = useState("");
  const [suggestions, setSuggestions] = useState<PriorWorkSuggestion[]>([]);
  const [querySuggestions, setQuerySuggestions] = useState<QuerySuggestion[]>(
    [],
  );

  const load = useCallback(
    async (
      text: string,
      next: SearchFilters,
      cursor: string | null,
    ): Promise<void> => {
      if (text.trim() === "") {
        setResults(null);
        return;
      }
      setLoading(true);
      setError(null);
      try {
        const found = await search(text, next, cursor);
        setResults(found);
        setReported({});
      } catch (loadError) {
        setError(errorMessage(loadError));
      } finally {
        setLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const result = await listProjects();
        if (!cancelled) setProjects(result.projects);
      } catch {
        // Anonymous readers search public work without a project list.
        if (!cancelled) setProjects([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setApplied(filters);
    setPage(0);
    setCursors([null]);
    setNotice(null);
    void load(query, filters, null);
  }

  function goNext() {
    if (results?.nextCursor === null || results === null) return;
    const next = results.nextCursor;
    setCursors((current) => [...current.slice(0, page + 1), next]);
    setPage(page + 1);
    void load(query, applied, next);
  }

  function goPrevious() {
    if (page === 0) return;
    const target = page - 1;
    setPage(target);
    void load(query, applied, cursors[target] ?? null);
  }

  function onFindPriorWork(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (draftTitle.trim() === "" && draftPurpose.trim() === "") {
      setError("Describe the gap or method you are drafting.");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    (async () => {
      try {
        const found = await suggestPriorWork({
          title: draftTitle,
          purpose: draftPurpose,
          constraints: draftConstraints
            .split(";")
            .map((value) => value.trim())
            .filter((value) => value !== ""),
          projectId: applied.projectId,
        });
        setSuggestions(found.suggestions);
        setQuerySuggestions(found.querySuggestions);
      } catch (suggestError) {
        setError(errorMessage(suggestError));
      } finally {
        setBusy(false);
      }
    })();
  }

  function onReport(item: SearchResultItem) {
    setBusy(true);
    setError(null);
    (async () => {
      try {
        await recordSearchFeedback({
          queryText: query,
          projectId: item.projectId,
          originId: item.ref.originId,
          revisionId: item.ref.revisionId,
          verdict: "irrelevant",
        });
        setReported((current) => ({
          ...current,
          [item.ref.revisionId]: true,
        }));
        setNotice(
          "Reported as irrelevant. It still shows until the next search.",
        );
      } catch (reportError) {
        setError(errorMessage(reportError));
      } finally {
        setBusy(false);
      }
    })();
  }

  const projectItems = [
    { value: "", label: "Every readable project" },
    ...projects.map((project) => ({ value: project.id, label: project.title })),
  ];
  const totalCount = results?.totalCount ?? 0;
  const items = results?.items ?? [];

  return (
    <>
      <div className="row-between">
        <h1>Search</h1>
        <span className="form-row">
          <Link href="/projects">Projects</Link>
          <Link href="/reviews">Reviews</Link>
        </span>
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

      <section className="card" aria-label="Scoped search">
        <h2>Scoped search</h2>
        <form className="form-stack" onSubmit={onSubmit}>
          <Field>
            <FieldLabel>What are you looking for?</FieldLabel>
            <Input
              name="query"
              value={query}
              placeholder="How much unique time is occupied when intervals overlap?"
              onValueChange={(value) => setQuery(value)}
            />
          </Field>
          <Field>
            <FieldLabel>Project</FieldLabel>
            <Select
              items={projectItems}
              value={filters.projectId}
              onValueChange={(value) =>
                setFilters((current) => ({
                  ...current,
                  projectId: value ?? "",
                }))
              }
            >
              <SelectTrigger aria-label="Project">
                <SelectValue placeholder="Every readable project" />
              </SelectTrigger>
              <SelectContent>
                {projectItems.map((item) => (
                  <SelectItem key={item.value || "any"} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field>
            <FieldLabel>Kind</FieldLabel>
            <Select
              items={kindItems}
              value={filters.kind}
              onValueChange={(value) =>
                setFilters((current) => ({
                  ...current,
                  kind: (value ?? "") as RecordKind | "",
                }))
              }
            >
              <SelectTrigger aria-label="Kind">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {kindItems.map((item) => (
                  <SelectItem key={item.value || "any"} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field>
            <FieldLabel>Include withdrawn work</FieldLabel>
            <Switch
              checked={filters.includeWithdrawn}
              onCheckedChange={(checked) =>
                setFilters((current) => ({
                  ...current,
                  includeWithdrawn: checked === true,
                }))
              }
            >
              <SwitchThumb />
            </Switch>
          </Field>
          <Field>
            <FieldLabel>Results per page</FieldLabel>
            <Select
              items={limitItems}
              value={String(filters.limit)}
              onValueChange={(value) =>
                setFilters((current) => ({
                  ...current,
                  limit: Number(value ?? "20"),
                }))
              }
            >
              <SelectTrigger aria-label="Results per page">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {limitItems.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <div className="form-row">
            <Button type="submit" disabled={loading || busy}>
              Search
            </Button>
            <Button
              type="button"
              disabled={loading || busy}
              onClick={() => {
                setQuery("");
                setFilters(defaultFilters);
                setApplied(defaultFilters);
                setResults(null);
                setCursors([null]);
                setPage(0);
              }}
            >
              Clear
            </Button>
          </div>
        </form>
      </section>

      <section className="card" aria-label="Search results">
        <div className="row-between">
          <h2>Results</h2>
          <span className="muted">
            {loading
              ? "Searching…"
              : `${totalCount} match${totalCount === 1 ? "" : "es"}`}
          </span>
        </div>
        {results === null ? (
          <p className="muted">
            Search only returns work you can read right now.
          </p>
        ) : items.length === 0 ? (
          <p className="muted">No readable work matches this query.</p>
        ) : (
          <ul className="plain-list record-list">
            {items.map((item) => (
              <li key={item.ref.revisionId}>
                <div className="row-between">
                  <Link href={revisionPath(item.projectId, item.ref)}>
                    {item.title}
                  </Link>
                  <span className="muted">
                    {item.kind} · revision {shortId(item.ref.revisionId)}
                  </span>
                </div>
                <p>
                  <span className="badge">{item.kind}</span>
                  {item.withdrawn ? (
                    <span className="badge">withdrawn</span>
                  ) : null}
                  {item.isCurrent ? null : (
                    <span className="badge">not current</span>
                  )}
                  <span className="badge">{item.visibility}</span>
                </p>
                <p>{item.snippet}</p>
                <MatchBadges item={item} />
                <div className="form-row">
                  <Button
                    type="button"
                    disabled={busy || reported[item.ref.revisionId] === true}
                    onClick={() => onReport(item)}
                  >
                    {reported[item.ref.revisionId] === true
                      ? "Reported"
                      : "Not relevant"}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
        <div className="form-row">
          <Button
            type="button"
            disabled={loading || busy || page === 0}
            onClick={goPrevious}
          >
            Previous
          </Button>
          <Button
            type="button"
            disabled={loading || busy || results?.nextCursor === null}
            onClick={goNext}
          >
            Next
          </Button>
          <span className="muted">Page {page + 1}</span>
        </div>
      </section>

      {results === null || results.relatedRecords.length === 0 ? null : (
        <section className="card" aria-label="Related records">
          <h2>Related records</h2>
          <ul className="plain-list">
            {results.relatedRecords.map((record) => (
              <li key={`${record.relation}/${record.ref.revisionId}`}>
                <Link href={revisionPath(record.projectId, record.ref)}>
                  {record.title}
                </Link>
                <span className="muted">
                  {" "}
                  · {record.relation.replace("_", " ")} · {record.kind}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="card" aria-label="Prior work">
        <h2>Prior work while drafting</h2>
        <form className="form-stack" onSubmit={onFindPriorWork}>
          <Field>
            <FieldLabel>Draft title</FieldLabel>
            <Input
              name="draftTitle"
              value={draftTitle}
              onValueChange={setDraftTitle}
            />
          </Field>
          <Field>
            <FieldLabel>Draft purpose</FieldLabel>
            <Textarea
              aria-label="Draft purpose"
              rows={3}
              value={draftPurpose}
              onValueChange={setDraftPurpose}
            />
          </Field>
          <Field>
            <FieldLabel>Constraints (separate with ;)</FieldLabel>
            <Input
              name="draftConstraints"
              value={draftConstraints}
              placeholder="half-open endpoints of measure zero; one shared coordinate"
              onValueChange={setDraftConstraints}
            />
          </Field>
          <div className="form-row">
            <Button type="submit" disabled={busy}>
              Find prior work
            </Button>
          </div>
        </form>
        {suggestions.length === 0 ? (
          <p className="muted">
            Nothing reusable yet. Suggestions only include work you can read.
          </p>
        ) : (
          <ul className="plain-list record-list">
            {suggestions.map((suggestion) => (
              <li key={suggestion.ref.revisionId}>
                <div className="row-between">
                  <Link
                    href={revisionPath(suggestion.projectId, suggestion.ref)}
                  >
                    {suggestion.title}
                  </Link>
                  <span className="muted">{suggestion.kind}</span>
                </div>
                <p>{suggestion.purpose}</p>
                <p className="muted">{suggestion.explanation.summary}</p>
                {suggestion.withdrawn ? (
                  <span className="badge">withdrawn</span>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        {querySuggestions.length === 0 ? null : (
          <div>
            <h3>Try these terms</h3>
            <p className="form-row">
              {querySuggestions.map((suggestion) => (
                <Button
                  key={`${suggestion.reason}/${suggestion.text}`}
                  type="button"
                  onClick={() => setQuery(suggestion.text)}
                >
                  {suggestion.text}
                </Button>
              ))}
            </p>
          </div>
        )}
      </section>
    </>
  );
}
