import { expect, test } from "vitest";
import type {
  CorpusDocument,
  CorpusQuery,
} from "../../packages/core/src/search/corpus";
import {
  buildSearchBenchmarkCorpus,
  CROSS_FIELD_RENAMED_PAIRS,
} from "../../packages/core/src/search/corpus";
import {
  buildSearchDocumentText,
  explainMatch,
  rankPlainKeywordSearch,
  rankPurposeSearch,
  tokenize,
} from "../../packages/core/src/search/scoring";

const TOP = 10;

const STRUCTURAL_TOKENS = new Set([
  "interval",
  "overlap",
  "monotone",
  "merge",
  "bounded",
  "extent",
  "coverage",
  "unique",
  "multiplicity",
  "sweep",
  "halfopen",
  "endpoint",
  "coordinate",
  "deterministic",
]);

function byKey(corpus: ReturnType<typeof buildSearchBenchmarkCorpus>) {
  const map = new Map<string, CorpusDocument>();
  for (const document of corpus.documents) {
    map.set(document.key, document);
  }
  return map;
}

function queryById(corpus: ReturnType<typeof buildSearchBenchmarkCorpus>) {
  const map = new Map<string, CorpusQuery>();
  for (const query of corpus.queries) {
    map.set(query.id, query);
  }
  return map;
}

test("corpus builds at least 1,000 distractors and keeps them flagged", () => {
  const corpus = buildSearchBenchmarkCorpus();
  const distractors = corpus.documents.filter((doc) => doc.isDistractor);
  expect(distractors.length).toBeGreaterThanOrEqual(1000);
  expect(new Set(corpus.documents.map((doc) => doc.key)).size).toBe(
    corpus.documents.length,
  );
  const fields = new Set(distractors.map((doc) => doc.field));
  expect(fields.size).toBeGreaterThanOrEqual(8);
  for (const field of ["biology", "physics", "scheduling", "statistics"]) {
    expect(fields.has(field)).toBe(true);
  }
  for (const document of distractors) {
    expect(document.purpose.length).toBeGreaterThan(0);
    expect(document.constraints.length).toBeGreaterThanOrEqual(3);
    expect(document.failureModes.length).toBeGreaterThanOrEqual(2);
    expect(document.isFalseAnalogy).toBe(false);
  }
});

test("corpus generation is deterministic across repeated runs", () => {
  const first = buildSearchBenchmarkCorpus();
  const second = buildSearchBenchmarkCorpus();
  expect(second).toEqual(first);
  expect(JSON.stringify(second)).toBe(JSON.stringify(first));

  const smallA = buildSearchBenchmarkCorpus({ distractorCount: 5 });
  const smallB = buildSearchBenchmarkCorpus({ distractorCount: 5 });
  expect(smallB).toEqual(smallA);
  expect(smallA.documents.filter((doc) => doc.isDistractor)).toHaveLength(5);

  const clamped = buildSearchBenchmarkCorpus({ distractorCount: 0 });
  expect(clamped.documents.filter((doc) => doc.isDistractor)).toHaveLength(1);
});

test("cross-field renamed pairs keep structural purpose while renaming terms", () => {
  const corpus = buildSearchBenchmarkCorpus();
  const documents = byKey(corpus);
  const queries = queryById(corpus);
  expect(CROSS_FIELD_RENAMED_PAIRS.length).toBeGreaterThanOrEqual(3);

  for (const pair of CROSS_FIELD_RENAMED_PAIRS) {
    const source = documents.get(pair.sourceMethodKey);
    const query = queries.get(pair.queryId);
    expect(source).toBeDefined();
    expect(query).toBeDefined();
    if (source === undefined || query === undefined) {
      continue;
    }
    expect(source.kind).toBe("method");
    expect(source.field).toBe(pair.sourceField);
    expect(pair.sourceField).not.toBe(pair.targetField);
    expect(query.expectedKeys).toContain(pair.sourceMethodKey);
    expect(pair.sharedStructuralTerms.length).toBeGreaterThanOrEqual(2);

    const queryTokens = new Set(tokenize(query.queryText));
    const renamedTerms = tokenize(
      [...source.originalTerms, ...source.projectVocabulary].join(" "),
    ).filter((token) => !STRUCTURAL_TOKENS.has(token));
    expect(renamedTerms.length).toBeGreaterThan(0);
    const leaked = renamedTerms.filter((token) => queryTokens.has(token));
    expect(leaked).toEqual([]);
  }
});

test("misleading analogies are numerous and share query surface keywords", () => {
  const corpus = buildSearchBenchmarkCorpus();
  const analogies = corpus.documents.filter((doc) => doc.isFalseAnalogy);
  expect(analogies.length).toBeGreaterThanOrEqual(15);

  const queryTokensByQuery = corpus.queries.map(
    (query) => new Set(tokenize(query.queryText)),
  );
  for (const analogy of analogies) {
    expect(analogy.isDistractor).toBe(false);
    const surface = new Set(
      tokenize(`${analogy.title} ${analogy.body} ${analogy.purpose}`),
    );
    const bestOverlap = Math.max(
      ...queryTokensByQuery.map((queryTokens) => {
        let shared = 0;
        for (const token of queryTokens) {
          if (surface.has(token)) {
            shared += 1;
          }
        }
        return shared;
      }),
    );
    expect(bestOverlap, analogy.key).toBeGreaterThanOrEqual(2);
  }
  const rejectedKeys = new Set(
    corpus.queries.flatMap((query) => query.rejectedFalseAnalogyKeys),
  );
  const analogyKeys = new Set(analogies.map((doc) => doc.key));
  for (const key of rejectedKeys) {
    expect(analogyKeys.has(key), key).toBe(true);
  }
});

test("purpose search keeps every expected record in the top ten", () => {
  const corpus = buildSearchBenchmarkCorpus();
  for (const query of corpus.queries) {
    const ranked = rankPurposeSearch(query, corpus.documents);
    const top = ranked.slice(0, TOP);
    const topKeys = top.map((match) => match.document.key);
    for (const expectedKey of query.expectedKeys) {
      expect(topKeys, `${query.id} -> ${expectedKey}`).toContain(expectedKey);
    }
    const positiveReasons = ranked
      .filter((match) => query.expectedKeys.includes(match.document.key))
      .map((match) => match.explanation);
    for (const reason of positiveReasons) {
      expect(reason.matchedPurposeTerms.length).toBeGreaterThan(0);
      expect(reason.summary.length).toBeGreaterThan(0);
      expect(reason.summary).toMatch(/Matched /);
    }
  }
});

test("purpose search outperforms plain keyword search on every fixture", () => {
  const corpus = buildSearchBenchmarkCorpus();
  let purposeRecalls = 0;
  let baselineRecalls = 0;

  for (const query of corpus.queries) {
    const purposeTop = rankPurposeSearch(query, corpus.documents)
      .slice(0, TOP)
      .map((match) => match.document.key);
    const baselineTop = rankPlainKeywordSearch(
      query.queryText,
      corpus.documents,
    )
      .slice(0, TOP)
      .map((match) => match.document.key);

    const purposeHits = query.expectedKeys.filter((key) =>
      purposeTop.includes(key),
    ).length;
    const baselineHits = query.expectedKeys.filter((key) =>
      baselineTop.includes(key),
    ).length;

    expect(purposeHits, query.id).toBe(query.expectedKeys.length);
    if (baselineHits === query.expectedKeys.length) {
      expect(query.plainKeywordBaselineMisses, query.id).toBe(false);
    } else {
      expect(query.plainKeywordBaselineMisses, query.id).toBe(true);
    }
    purposeRecalls += purposeHits / query.expectedKeys.length;
    baselineRecalls += baselineHits / query.expectedKeys.length;
  }

  const purposeMean = purposeRecalls / corpus.queries.length;
  const baselineMean = baselineRecalls / corpus.queries.length;
  expect(purposeMean).toBe(1);
  expect(baselineMean).toBeLessThan(purposeMean);
});

test("rejected misleading analogies rank below every expected record", () => {
  const corpus = buildSearchBenchmarkCorpus();
  for (const query of corpus.queries) {
    const ranked = rankPurposeSearch(query, corpus.documents);
    const rankOf = new Map(
      ranked.map((match) => [match.document.key, match.rank] as const),
    );
    const expectedRanks = query.expectedKeys.map((key) => {
      const rank = rankOf.get(key);
      expect(rank, `${query.id} missing ${key}`).toBeDefined();
      return rank ?? Number.POSITIVE_INFINITY;
    });
    const rejectedRanks = query.rejectedFalseAnalogyKeys.map((key) => {
      const rank = rankOf.get(key);
      expect(rank, `${query.id} missing ${key}`).toBeDefined();
      return rank ?? Number.NEGATIVE_INFINITY;
    });
    const worstExpected = Math.max(...expectedRanks);
    const bestRejected = Math.min(...rejectedRanks);
    expect(bestRejected, query.id).toBeGreaterThan(worstExpected);
  }
});

test("explainMatch names purpose, constraints, vocabulary, and warnings", () => {
  const corpus = buildSearchBenchmarkCorpus();
  const documents = byKey(corpus);
  const merge = documents.get("method-merge");
  const sum = documents.get("false-sum-lengths");
  const cost = corpus.queries.find((query) => query.id === "q-cumulative-cost");
  const coverageQuery = corpus.queries.find(
    (query) => query.id === "q-unique-time",
  );
  expect(merge).toBeDefined();
  expect(sum).toBeDefined();
  expect(cost).toBeDefined();
  expect(coverageQuery).toBeDefined();
  if (
    merge === undefined ||
    sum === undefined ||
    cost === undefined ||
    coverageQuery === undefined
  ) {
    return;
  }

  const positive = explainMatch(coverageQuery, merge);
  expect(positive.matchedPurposeTerms.length).toBeGreaterThan(0);
  expect(positive.matchedConstraints.length).toBeGreaterThan(0);
  expect(positive.matchedVocabulary.length).toBeGreaterThan(0);
  expect(positive.summary).toContain("constraints");

  const negative = explainMatch(coverageQuery, sum);
  expect(negative.matchedConstraints.length).toBeLessThan(
    positive.matchedConstraints.length,
  );
  expect(negative.matchedFailureWarnings.length).toBeGreaterThan(0);

  const costExplanation = explainMatch(cost, merge);
  expect(costExplanation.matchedFailureWarnings.length).toBeGreaterThan(0);
});

test("tokenize folds structural synonyms and stems surface forms", () => {
  expect(tokenize("Overlapping INTERVALS")).toContain("overlap");
  expect(tokenize("Overlapping INTERVALS")).toContain("interval");
  expect(tokenize("segments and spans and windows")).toEqual([
    "interval",
    "interval",
    "interval",
  ]);
  expect(tokenize("collision")).toContain("overlap");
  expect(tokenize("non-decreasing order")).toContain("monotone");
  expect(tokenize("coalesce the union")).toEqual(["merge", "merge"]);
  expect(tokenize("finite capped limit")).toEqual([
    "bounded",
    "bounded",
    "bounded",
  ]);
  expect(tokenize("duration gap distance")).toEqual([
    "extent",
    "extent",
    "extent",
  ]);
  expect(tokenize("half-open endpoints")).toEqual(["halfopen", "endpoint"]);
});

test("buildSearchDocumentText emits weighted A/B/C/D sections", () => {
  const corpus = buildSearchBenchmarkCorpus({ distractorCount: 1 });
  const document = corpus.documents.find((doc) => doc.key === "method-merge");
  expect(document).toBeDefined();
  if (document === undefined) {
    return;
  }
  const text = buildSearchDocumentText(document);
  for (const label of ["A:", "B:", "C:", "D:"]) {
    expect(text).toContain(label);
  }
  expect(text).toContain(document.title);
  expect(text).toContain(document.constraints[0] ?? "");
  expect(text).toContain(document.body);
});
