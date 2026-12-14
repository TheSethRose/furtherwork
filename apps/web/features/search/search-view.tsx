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
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";
import { Textarea } from "@ui-sdk/react/textarea";
import Link from "next/link";
import type { FormEvent } from "react";
import { useCallback, useEffect, useState } from "react";
import {
  KindBadge,
  StatusBadge,
  VisibilityBadge,
} from "../../components/badges";
import { EmptyState } from "../../components/empty-state";
import {
  AlertIcon,
  HistoryIcon,
  LinkIcon,
  SearchIcon,
  TagIcon,
  XIcon,
} from "../../components/icons";
import { KindIcon } from "../../components/kind-icon";
import { MetaItem, MetaRow } from "../../components/meta";
import { Mono } from "../../components/mono";
import { PageHeader } from "../../components/page-header";
import { Section } from "../../components/section";
import type { VisibleProject } from "../account/api";
import { errorMessage, listProjects } from "../account/api";
import type {
  MatchExplanation,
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
import "./search-methods.css";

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

/** Says why an item was found. The chips below it name the matching terms. */
function matchSentence(explanation: MatchExplanation): string {
  const reasons = [
    explanation.matchedPurposeTerms.length > 0
      ? "its title or purpose uses your words"
      : null,
    explanation.matchedConstraints.length > 0 ? "it fits your limits" : null,
    explanation.matchedVocabulary.length > 0
      ? "it shares some of your terms"
      : null,
  ].filter((reason) => reason !== null);
  const last = reasons.pop();
  if (last === undefined) return "Found because its text matches your words.";
  return reasons.length === 0
    ? `Found because ${last}.`
    : `Found because ${reasons.join(", ")} and ${last}.`;
}

function MatchBadges({ explanation }: { explanation: MatchExplanation }) {
  const groups: [string, string[]][] = [
    ["purpose words in common", explanation.matchedPurposeTerms],
    ["fits your limits", explanation.matchedConstraints],
    ["shared words", explanation.matchedVocabulary],
  ];
  return (
    <>
      <p className="muted">{matchSentence(explanation)}</p>
      <div className="match-chips">
        {groups.map(([label, values]) =>
          values.length === 0 ? null : (
            <span key={label} className="badge match-chip">
              <TagIcon size={12} />
              <span>
                <span className="match-chip-label">{label}:</span>{" "}
                {values.slice(0, 3).join(", ")}
              </span>
            </span>
          ),
        )}
        {explanation.matchedFailureWarnings.length === 0 ? null : (
          <span className="badge status-badge match-chip" data-tone="warning">
            <AlertIcon size={12} />
            <span>
              known to fail when: {explanation.matchedFailureWarnings[0]}
            </span>
          </span>
        )}
      </div>
    </>
  );
}

function ResultRow({
  item,
  reported,
  busy,
  onReport,
}: {
  item: SearchResultItem;
  reported: boolean;
  busy: boolean;
  onReport: (item: SearchResultItem) => void;
}) {
  return (
    <li className="result-row">
      <KindIcon kind={item.kind} />
      <div className="result-main">
        <Link
          className="item-title"
          href={revisionPath(item.projectId, item.ref)}
        >
          {item.title}
        </Link>
        <MetaRow>
          <KindBadge kind={item.kind} />
          <VisibilityBadge visibility={item.visibility} />
          {item.withdrawn ? (
            <StatusBadge icon="x" tone="danger">
              withdrawn
            </StatusBadge>
          ) : null}
          {item.isCurrent ? null : (
            <StatusBadge icon="clock" tone="warning">
              older version
            </StatusBadge>
          )}
          <MetaItem icon={<HistoryIcon />}>
            version{" "}
            <Mono title={item.ref.revisionId}>
              {shortId(item.ref.revisionId)}
            </Mono>
          </MetaItem>
        </MetaRow>
        <p className="result-snippet">{item.snippet}</p>
        <MatchBadges explanation={item.explanation} />
      </div>
      <Button
        className="btn-ghost"
        type="button"
        disabled={busy || reported}
        onClick={() => onReport(item)}
      >
        {reported ? "Marked" : "Not relevant"}
      </Button>
    </li>
  );
}

type SearchTab = "search" | "prior";

export function SearchView() {
  const [tab, setTab] = useState<SearchTab>("search");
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
          "Marked as not relevant. It will stay here until your next search.",
        );
      } catch (reportError) {
        setError(errorMessage(reportError));
      } finally {
        setBusy(false);
      }
    })();
  }

  const projectItems = [
    { value: "", label: "All projects you can see" },
    ...projects.map((project) => ({ value: project.id, label: project.title })),
  ];
  const totalCount = results?.totalCount ?? 0;
  const items = results?.items ?? [];
  const related = results?.relatedRecords ?? [];

  return (
    <>
      <PageHeader
        icon={
          <span className="kind-icon kind-tone" data-size="40">
            <SearchIcon size={22} />
          </span>
        }
        title="Search"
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

      <Tabs
        value={tab}
        onValueChange={(value) => {
          if (value === "search" || value === "prior") setTab(value);
        }}
      >
        <TabsList className="icon-tabs" aria-label="Search">
          <TabsTab value="search">
            <SearchIcon />
            Search
          </TabsTab>
          <TabsTab value="prior">
            <HistoryIcon />
            Check for earlier work
          </TabsTab>
        </TabsList>

        <TabsPanel className="flow" value="search">
          <section aria-label="Search">
            <h2 className="sr-only">Search</h2>
            <form className="search-form" onSubmit={onSubmit}>
              <div className="search-bar">
                <Field>
                  <FieldLabel>What are you looking for?</FieldLabel>
                  <div className="search-input">
                    <SearchIcon size={18} />
                    <Input
                      name="query"
                      value={query}
                      placeholder="Which parts of the proof still need explaining?"
                      onValueChange={(value) => setQuery(value)}
                    />
                  </div>
                </Field>
                <Button
                  data-variant="solid"
                  type="submit"
                  disabled={loading || busy}
                >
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
              <div className="filter-bar search-filters">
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
                      <SelectValue placeholder="All projects you can see" />
                    </SelectTrigger>
                    <SelectContent>
                      {projectItems.map((item) => (
                        <SelectItem
                          key={item.value || "any"}
                          value={item.value}
                        >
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
                        <SelectItem
                          key={item.value || "any"}
                          value={item.value}
                        >
                          {item.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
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
              </div>
            </form>
          </section>

          <div className={related.length === 0 ? undefined : "split"}>
            <Section
              actions={
                results === null && !loading ? null : (
                  <span className="muted">
                    {loading
                      ? "Searching…"
                      : `${totalCount} match${totalCount === 1 ? "" : "es"}`}
                  </span>
                )
              }
              icon={<SearchIcon />}
              label="Search results"
              title="Results"
            >
              {results === null ? (
                <EmptyState icon={<SearchIcon />}>
                  Search shows only work you can see.
                </EmptyState>
              ) : items.length === 0 ? (
                <EmptyState icon={<XIcon />}>
                  Nothing you can see matches this search.
                </EmptyState>
              ) : (
                <ul className="plain-list record-list">
                  {items.map((item) => (
                    <ResultRow
                      busy={busy}
                      item={item}
                      key={item.ref.revisionId}
                      onReport={onReport}
                      reported={reported[item.ref.revisionId] === true}
                    />
                  ))}
                </ul>
              )}
              {results === null ? null : (
                <div className="toolbar">
                  <Button
                    type="button"
                    disabled={loading || busy || page === 0}
                    onClick={goPrevious}
                  >
                    Previous
                  </Button>
                  <Button
                    type="button"
                    disabled={loading || busy || results.nextCursor === null}
                    onClick={goNext}
                  >
                    Next
                  </Button>
                  <span className="muted num">Page {page + 1}</span>
                </div>
              )}
            </Section>

            {related.length === 0 ? null : (
              <aside className="aside-panel">
                <Section
                  count={related.length}
                  icon={<LinkIcon />}
                  label="Related records"
                  title="Related records"
                >
                  <ul className="plain-list related-list">
                    {related.map((record) => (
                      <li key={`${record.relation}/${record.ref.revisionId}`}>
                        <KindIcon kind={record.kind} size={24} />
                        <div>
                          <Link
                            href={revisionPath(record.projectId, record.ref)}
                          >
                            {record.title}
                          </Link>
                          <p className="muted">
                            {record.relation.replaceAll("_", " ")} ·{" "}
                            {record.kind}
                          </p>
                        </div>
                      </li>
                    ))}
                  </ul>
                </Section>
              </aside>
            )}
          </div>
        </TabsPanel>

        <TabsPanel value="prior">
          <section aria-label="Check for earlier work">
            <h2 className="sr-only">Check for earlier work</h2>
            <div className="split prior-split">
              <form className="aside-panel" onSubmit={onFindPriorWork}>
                <Field>
                  <FieldLabel>Working title</FieldLabel>
                  <Input
                    name="draftTitle"
                    value={draftTitle}
                    onValueChange={setDraftTitle}
                  />
                </Field>
                <Field>
                  <FieldLabel>What it is for</FieldLabel>
                  <Textarea
                    aria-label="What it is for"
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
                    placeholder="no unproven steps; checked by computer"
                    onValueChange={setDraftConstraints}
                  />
                </Field>
                <div className="form-row">
                  <Button data-variant="solid" type="submit" disabled={busy}>
                    Find earlier work
                  </Button>
                </div>
              </form>

              <div className="flow">
                {suggestions.length === 0 ? (
                  <EmptyState icon={<HistoryIcon />}>
                    No earlier work found. Suggestions include only work you can
                    see.
                  </EmptyState>
                ) : (
                  <ul className="plain-list record-list">
                    {suggestions.map((suggestion) => (
                      <li
                        className="result-row"
                        key={suggestion.ref.revisionId}
                      >
                        <KindIcon kind={suggestion.kind} />
                        <div className="result-main">
                          <Link
                            className="item-title"
                            href={revisionPath(
                              suggestion.projectId,
                              suggestion.ref,
                            )}
                          >
                            {suggestion.title}
                          </Link>
                          <MetaRow>
                            <KindBadge kind={suggestion.kind} />
                            {suggestion.withdrawn ? (
                              <StatusBadge icon="x" tone="danger">
                                withdrawn
                              </StatusBadge>
                            ) : null}
                          </MetaRow>
                          <p className="result-snippet">{suggestion.purpose}</p>
                          <MatchBadges explanation={suggestion.explanation} />
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
                {querySuggestions.length === 0 ? null : (
                  <Section icon={<TagIcon />} level={3} title="Try these terms">
                    <div className="toolbar">
                      {querySuggestions.map((suggestion) => (
                        <Button
                          key={`${suggestion.reason}/${suggestion.text}`}
                          type="button"
                          onClick={() => {
                            setQuery(suggestion.text);
                            setTab("search");
                          }}
                        >
                          <SearchIcon />
                          {suggestion.text}
                        </Button>
                      ))}
                    </div>
                  </Section>
                )}
              </div>
            </div>
          </section>
        </TabsPanel>
      </Tabs>
    </>
  );
}
