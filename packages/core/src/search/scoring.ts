/**
 * Shared search text helpers for Package 11.
 *
 * Everything here is pure and deterministic. PostgreSQL indexing (11.02) and
 * offline ranking benchmarks (11.06/11.07) call the same functions so a match
 * explained in the UI describes the same text the database indexes.
 */

/** The fields any searchable record must expose. Extra fields are ignored. */
export interface SearchableDocument {
  readonly title: string;
  readonly body: string;
  readonly purpose: string;
  readonly constraints?: readonly string[];
  readonly failureModes?: readonly string[];
  readonly originalTerms?: readonly string[];
  readonly projectVocabulary?: readonly string[];
  readonly citations?: readonly string[];
}

/** A query can be plain text or a structured benchmark query. */
export interface SearchQuery {
  readonly queryText: string;
  readonly targetPurpose?: string;
  readonly requiredConstraints?: readonly string[];
}

export interface MatchExplanation {
  /** Structural purpose terms the document and query share. */
  matchedPurposeTerms: string[];
  /** Required query constraints the document actually satisfies. */
  matchedConstraints: string[];
  /** Shared project or original vocabulary terms. */
  matchedVocabulary: string[];
  /** Document failure modes that contradict a required constraint. */
  matchedFailureWarnings: string[];
  /** One-line human summary; always non-empty. */
  summary: string;
}

export interface RankedMatch<T extends SearchableDocument> {
  document: T;
  /** Higher is better. Comparable only within one ranking call. */
  score: number;
  /** 1-based position. */
  rank: number;
  explanation: MatchExplanation;
}

const STOP_WORDS = new Set([
  "a",
  "about",
  "above",
  "after",
  "all",
  "also",
  "an",
  "and",
  "any",
  "are",
  "as",
  "at",
  "be",
  "because",
  "been",
  "before",
  "being",
  "below",
  "between",
  "both",
  "but",
  "by",
  "can",
  "could",
  "did",
  "do",
  "does",
  "done",
  "during",
  "each",
  "for",
  "from",
  "further",
  "had",
  "has",
  "have",
  "having",
  "he",
  "her",
  "here",
  "him",
  "his",
  "how",
  "if",
  "in",
  "into",
  "is",
  "it",
  "its",
  "may",
  "might",
  "more",
  "most",
  "must",
  "my",
  "of",
  "on",
  "once",
  "one",
  "only",
  "or",
  "other",
  "our",
  "out",
  "over",
  "per",
  "same",
  "she",
  "should",
  "so",
  "some",
  "such",
  "than",
  "that",
  "the",
  "their",
  "them",
  "then",
  "there",
  "these",
  "they",
  "this",
  "those",
  "through",
  "to",
  "under",
  "until",
  "up",
  "very",
  "was",
  "we",
  "were",
  "what",
  "when",
  "where",
  "which",
  "while",
  "who",
  "whom",
  "whose",
  "why",
  "will",
  "with",
  "within",
  "would",
  "you",
  "your",
  "re",
  "requires",
  "require",
  "required",
  "need",
  "needs",
  "needed",
  "allow",
  "allows",
  "using",
  "use",
  "uses",
  "used",
]);

/**
 * Words that flip the polarity of everything after them in the same clause.
 * "no multiplicity", "not union coverage", "discards multiplicity" must score
 * as constraint violations, never as matches.
 */
const NEGATORS = new Set([
  "no",
  "not",
  "never",
  "without",
  "nor",
  "neither",
  "excluding",
  "except",
  "unless",
  "lacks",
  "lack",
  "lacking",
  "absent",
  "fails",
  "fail",
  "failed",
  "failing",
  "cannot",
  "ignores",
  "ignore",
  "ignoring",
  "discards",
  "discard",
  "discarding",
  "removes",
  "remove",
  "removing",
  "drops",
  "drop",
  "omits",
  "omit",
  "omitting",
  "avoids",
  "avoid",
  "avoiding",
  "unsupported",
  "invalid",
  "breaks",
  "break",
  "breaking",
  "instead",
]);

const PHRASE_FOLDS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bhalf[-\s]?open\b/g, " halfopen "],
  [/\bdouble[-\s]?count(?:s|ed|ing)?\b/g, " multiplicity "],
  [/\b(?:counted|counts|paid|pays)\s+twice\b/g, " multiplicity "],
  [/\bnon[-\s]decreasing\b/g, " monotone "],
  [/\border[-\s]preserving\b/g, " monotone "],
  [/\bper[-\s]interval\b/g, " multiplicity "],
  [/\brather\s+than\b/g, " not "],
  [/\binstead\s+of\b/g, " not "],
  [/\bassum\w*\s+(?:no|never)\b/g, " not "],
  [/\bmonte\s*carlo\b/g, " approximate "],
];

/**
 * Structural synonym folding. Concepts that play the same role in a method
 * must fold to one canonical token even when the field vocabulary differs.
 * Requirement groups: interval/segment/span/window/range,
 * overlap/intersect/collision, monotone/order-preserving/non-decreasing,
 * merge/coalesce/union, bounded/finite/capped, distance/duration/gap. Extra
 * groups keep cost, coverage and correction queries honest.
 */
const SYNONYMS = new Map<string, string>([
  ["interval", "interval"],
  ["intervals", "interval"],
  ["segment", "interval"],
  ["segments", "interval"],
  ["span", "interval"],
  ["spans", "interval"],
  ["window", "interval"],
  ["windows", "interval"],
  ["range", "interval"],
  ["ranges", "interval"],
  ["stretch", "interval"],
  ["stretches", "interval"],
  ["band", "interval"],
  ["bands", "interval"],
  ["slot", "interval"],
  ["slots", "interval"],
  ["period", "interval"],
  ["periods", "interval"],
  ["overlap", "overlap"],
  ["overlaps", "overlap"],
  ["overlapping", "overlap"],
  ["overlapped", "overlap"],
  ["intersect", "overlap"],
  ["intersects", "overlap"],
  ["intersecting", "overlap"],
  ["intersection", "overlap"],
  ["intersections", "overlap"],
  ["collision", "overlap"],
  ["collisions", "overlap"],
  ["collide", "overlap"],
  ["collides", "overlap"],
  ["shared", "overlap"],
  ["sharing", "overlap"],
  ["share", "overlap"],
  ["monotone", "monotone"],
  ["monotonic", "monotone"],
  ["monotonically", "monotone"],
  ["sorted", "monotone"],
  ["sort", "monotone"],
  ["sorting", "monotone"],
  ["orderpreserving", "monotone"],
  ["nondecreasing", "monotone"],
  ["merge", "merge"],
  ["merges", "merge"],
  ["merged", "merge"],
  ["merging", "merge"],
  ["coalesce", "merge"],
  ["coalesces", "merge"],
  ["coalesced", "merge"],
  ["coalescing", "merge"],
  ["union", "merge"],
  ["unions", "merge"],
  ["combine", "merge"],
  ["combines", "merge"],
  ["combined", "merge"],
  ["combining", "merge"],
  ["consolidate", "merge"],
  ["consolidated", "merge"],
  ["bounded", "bounded"],
  ["bound", "bounded"],
  ["bounds", "bounded"],
  ["finite", "bounded"],
  ["capped", "bounded"],
  ["cap", "bounded"],
  ["limited", "bounded"],
  ["limit", "bounded"],
  ["limits", "bounded"],
  ["ceiling", "bounded"],
  ["distance", "extent"],
  ["distances", "extent"],
  ["duration", "extent"],
  ["durations", "extent"],
  ["gap", "extent"],
  ["gaps", "extent"],
  ["length", "extent"],
  ["lengths", "extent"],
  ["extent", "extent"],
  ["extents", "extent"],
  ["metre", "extent"],
  ["metres", "extent"],
  ["meter", "extent"],
  ["meters", "extent"],
  ["coverage", "coverage"],
  ["covered", "coverage"],
  ["cover", "coverage"],
  ["covers", "coverage"],
  ["covering", "coverage"],
  ["occupancy", "coverage"],
  ["occupied", "coverage"],
  ["occupies", "coverage"],
  ["occupy", "coverage"],
  ["measure", "coverage"],
  ["measured", "coverage"],
  ["measures", "coverage"],
  ["measuring", "coverage"],
  ["measurement", "coverage"],
  ["measurements", "coverage"],
  ["unique", "unique"],
  ["uniquely", "unique"],
  ["distinct", "unique"],
  ["distinctly", "unique"],
  ["exclusive", "unique"],
  ["exclusively", "unique"],
  ["disjoint", "unique"],
  ["multiplicity", "multiplicity"],
  ["duplicate", "multiplicity"],
  ["duplicates", "multiplicity"],
  ["duplicated", "multiplicity"],
  ["twice", "multiplicity"],
  ["repeated", "multiplicity"],
  ["repeat", "multiplicity"],
  ["occurrence", "multiplicity"],
  ["occurrences", "multiplicity"],
  ["sweep", "sweep"],
  ["sweeps", "sweep"],
  ["sweeping", "sweep"],
  ["scan", "sweep"],
  ["scans", "sweep"],
  ["scanning", "sweep"],
  ["pass", "sweep"],
  ["passes", "sweep"],
  ["traversal", "sweep"],
  ["traverse", "sweep"],
  ["iterate", "sweep"],
  ["iteration", "sweep"],
  ["halfopen", "halfopen"],
  ["endpoint", "endpoint"],
  ["endpoints", "endpoint"],
  ["boundary", "endpoint"],
  ["boundaries", "endpoint"],
  ["edge", "endpoint"],
  ["edges", "endpoint"],
  ["border", "endpoint"],
  ["coordinate", "coordinate"],
  ["coordinates", "coordinate"],
  ["axis", "coordinate"],
  ["axes", "coordinate"],
  ["linear", "coordinate"],
  ["line", "coordinate"],
  ["lines", "coordinate"],
  ["baseline", "coordinate"],
  ["baselines", "coordinate"],
  ["cost", "cost"],
  ["costs", "cost"],
  ["charge", "cost"],
  ["charges", "cost"],
  ["charged", "cost"],
  ["charging", "cost"],
  ["bill", "cost"],
  ["billed", "cost"],
  ["billing", "cost"],
  ["invoice", "cost"],
  ["invoices", "cost"],
  ["fee", "cost"],
  ["fees", "cost"],
  ["price", "cost"],
  ["priced", "cost"],
  ["pricing", "cost"],
  ["paid", "cost"],
  ["pay", "cost"],
  ["pays", "cost"],
  ["payment", "cost"],
  ["payments", "cost"],
  ["expense", "cost"],
  ["expenses", "cost"],
  ["expenditure", "cost"],
  ["budget", "cost"],
  ["spend", "cost"],
  ["spending", "cost"],
  ["cumulative", "cumulative"],
  ["cumulatively", "cumulative"],
  ["accumulated", "cumulative"],
  ["accumulation", "cumulative"],
  ["accumulate", "cumulative"],
  ["sum", "sum"],
  ["sums", "sum"],
  ["summed", "sum"],
  ["summing", "sum"],
  ["add", "sum"],
  ["adds", "sum"],
  ["added", "sum"],
  ["addition", "sum"],
  ["recompute", "recompute"],
  ["recomputed", "recompute"],
  ["recomputing", "recompute"],
  ["recomputation", "recompute"],
  ["regenerate", "recompute"],
  ["regenerated", "recompute"],
  ["invalidate", "recompute"],
  ["invalidated", "recompute"],
  ["stale", "recompute"],
  ["refresh", "recompute"],
  ["refreshed", "recompute"],
  ["approximate", "approximate"],
  ["approximated", "approximate"],
  ["approximation", "approximate"],
  ["approximately", "approximate"],
  ["estimate", "approximate"],
  ["estimated", "approximate"],
  ["estimation", "approximate"],
  ["sampling", "approximate"],
  ["sampled", "approximate"],
  ["corrected", "correct"],
  ["correction", "correct"],
  ["corrections", "correct"],
  ["fix", "correct"],
  ["fixed", "correct"],
  ["revised", "correct"],
  ["revision", "correct"],
  ["deterministic", "deterministic"],
  ["deterministically", "deterministic"],
  ["repeatable", "deterministic"],
  ["reproducible", "deterministic"],
]);

function foldPhrases(text: string): string {
  let folded = ` ${text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")} `;
  for (const [pattern, replacement] of PHRASE_FOLDS) {
    folded = folded.replace(pattern, replacement);
  }
  return folded;
}

function stemToken(token: string): string {
  if (token.length > 4 && token.endsWith("ies")) {
    return `${token.slice(0, -3)}y`;
  }
  if (token.length > 5 && token.endsWith("ing")) {
    return token.slice(0, -3);
  }
  if (token.length > 4 && token.endsWith("ied")) {
    return `${token.slice(0, -3)}y`;
  }
  if (token.length > 4 && token.endsWith("ed")) {
    return token.slice(0, -2);
  }
  if (
    token.length > 4 &&
    (token.endsWith("ches") ||
      token.endsWith("shes") ||
      token.endsWith("xes") ||
      token.endsWith("sses"))
  ) {
    return token.slice(0, -2);
  }
  if (token.length > 3 && token.endsWith("s") && !token.endsWith("ss")) {
    return token.slice(0, -1);
  }
  return token;
}

function foldToken(rawToken: string): string {
  const exact = SYNONYMS.get(rawToken);
  if (exact !== undefined) {
    return exact;
  }
  const stemmed = stemToken(rawToken);
  const stemmedMatch = SYNONYMS.get(stemmed);
  if (stemmedMatch !== undefined) {
    return stemmedMatch;
  }
  const reExtended = SYNONYMS.get(`${stemmed}e`);
  if (reExtended !== undefined) {
    return reExtended;
  }
  return stemmed;
}

/**
 * Lowercase, strip diacritics, split into word tokens, drop function words,
 * then fold structural synonyms and light suffixes.
 */
export function tokenize(text: string): string[] {
  const tokens: string[] = [];
  for (const match of foldPhrases(text).matchAll(/[\p{L}\p{N}]+/gu)) {
    const token = foldToken(match[0]);
    if (token.length < 2 || STOP_WORDS.has(token)) {
      continue;
    }
    tokens.push(token);
  }
  return tokens;
}

interface StructuralSignature {
  positive: Set<string>;
  negative: Set<string>;
  tokens: string[];
}

const CLAUSE_SPLIT = /[,;:.!?|]|\band\b|\bbut\b/g;

function signatureOf(phrases: readonly string[]): StructuralSignature {
  const positive = new Set<string>();
  const negative = new Set<string>();
  const allTokens: string[] = [];
  for (const phrase of phrases) {
    for (const clause of phrase.split(CLAUSE_SPLIT)) {
      const tokens = tokenize(clause);
      let negating = false;
      for (const token of tokens) {
        if (NEGATORS.has(token)) {
          negating = true;
          continue;
        }
        allTokens.push(token);
        if (negating) {
          negative.add(token);
        } else {
          positive.add(token);
        }
      }
    }
  }
  return { positive, negative, tokens: allTokens };
}

function contentTerms(tokens: readonly string[], limit = 8): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const token of tokens) {
    if (NEGATORS.has(token) || seen.has(token)) {
      continue;
    }
    seen.add(token);
    result.push(token);
    if (result.length >= limit) {
      break;
    }
  }
  return result;
}

/**
 * Format a record as weighted PostgreSQL `tsvector` input text:
 * A = title + purpose, B = constraints + failure modes,
 * C = original terms + project vocabulary, D = body + citations.
 */
export function buildSearchDocumentText(doc: SearchableDocument): string {
  const section = (label: string, parts: readonly string[]): string => {
    const content = parts.filter((part) => part.trim().length > 0).join(" | ");
    return `${label}: ${content}`;
  };
  return [
    section("A", [doc.title, doc.purpose]),
    section("B", [...(doc.constraints ?? []), ...(doc.failureModes ?? [])]),
    section("C", [
      ...(doc.originalTerms ?? []),
      ...(doc.projectVocabulary ?? []),
    ]),
    section("D", [doc.body, ...(doc.citations ?? [])]),
  ].join("\n");
}

function normalizeQuery(query: string | SearchQuery): {
  text: string;
  purposeText: string;
  requiredConstraints: readonly string[];
} {
  if (typeof query === "string") {
    return { text: query, purposeText: query, requiredConstraints: [] };
  }
  return {
    text: query.queryText,
    purposeText: query.targetPurpose ?? query.queryText,
    requiredConstraints: query.requiredConstraints ?? [],
  };
}

function documentFields(doc: SearchableDocument): {
  constraints: readonly string[];
  failureModes: readonly string[];
  originalTerms: readonly string[];
  projectVocabulary: readonly string[];
  citations: readonly string[];
} {
  return {
    constraints: doc.constraints ?? [],
    failureModes: doc.failureModes ?? [],
    originalTerms: doc.originalTerms ?? [],
    projectVocabulary: doc.projectVocabulary ?? [],
    citations: doc.citations ?? [],
  };
}

function idfWeight(
  token: string,
  df: Map<string, number>,
  total: number,
): number {
  const frequency = df.get(token) ?? 0;
  return Math.log(1 + (total + 1) / (frequency + 0.5));
}

interface PreparedDocument<T extends SearchableDocument> {
  document: T;
  index: number;
  purposeSet: Set<string>;
  purposeTokens: string[];
  constraintSignature: StructuralSignature;
  failureSignature: StructuralSignature;
  vocabularySet: Set<string>;
  keywordSet: Set<string>;
  titleSet: Set<string>;
}

interface PreparedCorpus<T extends SearchableDocument> {
  documents: PreparedDocument<T>[];
  df: Map<string, number>;
}

const preparedCache = new WeakMap<
  readonly SearchableDocument[],
  PreparedCorpus<SearchableDocument>
>();

function prepareCorpus<T extends SearchableDocument>(
  docs: readonly T[],
): PreparedCorpus<T> {
  const cached = preparedCache.get(docs);
  if (cached !== undefined) {
    return cached as unknown as PreparedCorpus<T>;
  }
  const df = new Map<string, number>();
  const documents: PreparedDocument<T>[] = docs.map((document, index) => {
    const fields = documentFields(document);
    const purposeTokens = tokenize(`${document.title} ${document.purpose}`);
    const constraintSignature = signatureOf(fields.constraints);
    const failureSignature = signatureOf(fields.failureModes);
    const vocabularySet = new Set(
      tokenize(
        [...fields.originalTerms, ...fields.projectVocabulary].join(" "),
      ),
    );
    const titleSet = new Set(tokenize(document.title));
    const keywordSet = new Set(tokenize(`${document.title} ${document.body}`));
    const allTokens = new Set([
      ...purposeTokens,
      ...constraintSignature.tokens,
      ...failureSignature.tokens,
      ...vocabularySet,
      ...keywordSet,
      ...tokenize(fields.citations.join(" ")),
    ]);
    for (const token of allTokens) {
      df.set(token, (df.get(token) ?? 0) + 1);
    }
    return {
      document,
      index,
      purposeSet: new Set(purposeTokens),
      purposeTokens,
      constraintSignature,
      failureSignature,
      vocabularySet,
      keywordSet,
      titleSet,
    };
  });
  const prepared: PreparedCorpus<T> = { documents, df };
  preparedCache.set(
    docs as readonly SearchableDocument[],
    prepared as unknown as PreparedCorpus<SearchableDocument>,
  );
  return prepared;
}

interface ConstraintOutcome {
  coverage: number;
  satisfied: boolean;
  violated: boolean;
}

function evaluateConstraint(
  required: StructuralSignature,
  doc: StructuralSignature,
): ConstraintOutcome {
  const positives = [...required.positive];
  const negatives = [...required.negative];
  let matchedPositives = 0;
  let contradictedPositives = 0;
  for (const token of positives) {
    if (doc.positive.has(token)) {
      matchedPositives += 1;
    } else if (doc.negative.has(token)) {
      contradictedPositives += 1;
    }
  }
  let contradictedNegatives = 0;
  for (const token of negatives) {
    if (doc.positive.has(token)) {
      contradictedNegatives += 1;
    }
  }
  const positiveCoverage =
    positives.length === 0 ? 1 : matchedPositives / positives.length;
  const positivePenalty =
    positives.length === 0 ? 0 : contradictedPositives / positives.length;
  const negativePenalty =
    negatives.length === 0 ? 0 : contradictedNegatives / negatives.length;
  const coverage = Math.max(
    -1,
    Math.min(
      1,
      positiveCoverage - 0.6 * positivePenalty - 0.5 * negativePenalty,
    ),
  );
  const satisfied =
    positiveCoverage >= 0.6 && positivePenalty === 0 && negativePenalty === 0;
  return {
    coverage,
    satisfied,
    violated: contradictedPositives > 0 || contradictedNegatives > 0,
  };
}

function failurePenalty(
  requiredConstraints: readonly StructuralSignature[],
  doc: PreparedDocument<SearchableDocument>,
): number {
  let penalty = 0;
  for (const required of requiredConstraints) {
    for (const token of required.positive) {
      if (
        !doc.constraintSignature.positive.has(token) &&
        doc.failureSignature.negative.has(token)
      ) {
        penalty += 6;
      }
    }
    for (const token of required.negative) {
      if (
        !doc.constraintSignature.negative.has(token) &&
        doc.failureSignature.positive.has(token)
      ) {
        penalty += 6;
      }
    }
  }
  return Math.min(24, penalty);
}

interface ScoredDocument<T extends SearchableDocument> {
  document: T;
  index: number;
  score: number;
  explanation: MatchExplanation;
}

function clampUnit(value: number): number {
  if (value < 0) {
    return 0;
  }
  if (value > 1) {
    return 1;
  }
  return value;
}

function scoreDocument<T extends SearchableDocument>(
  query: ReturnType<typeof normalizeQuery>,
  prepared: PreparedDocument<T>,
  corpus: PreparedCorpus<T>,
): ScoredDocument<T> {
  const total = corpus.documents.length;
  const purposeQueryTokens = [...new Set(tokenize(query.purposeText))];
  const allQueryTokens = [
    ...new Set(
      tokenize(
        [query.text, query.purposeText, ...query.requiredConstraints].join(" "),
      ),
    ),
  ];
  const idf = (token: string): number => idfWeight(token, corpus.df, total);

  const matchedPurposeTokens = purposeQueryTokens.filter((token) =>
    prepared.purposeSet.has(token),
  );
  const totalPurposeIdf = purposeQueryTokens.reduce(
    (sum, token) => sum + idf(token),
    0,
  );
  const matchedPurposeIdf = matchedPurposeTokens.reduce(
    (sum, token) => sum + idf(token),
    0,
  );
  const purposeScore =
    totalPurposeIdf === 0 ? 0 : 30 * (matchedPurposeIdf / totalPurposeIdf);

  const requiredSignatures = query.requiredConstraints.map((constraint) =>
    signatureOf([constraint]),
  );
  let constraintScore = 0;
  let satisfiedCount = 0;
  for (const required of requiredSignatures) {
    const outcome = evaluateConstraint(required, prepared.constraintSignature);
    constraintScore += outcome.coverage;
    if (outcome.satisfied) {
      satisfiedCount += 1;
    }
  }
  if (requiredSignatures.length > 0) {
    constraintScore = (40 * constraintScore) / requiredSignatures.length;
  }

  const matchedVocabulary = allQueryTokens.filter((token) =>
    prepared.vocabularySet.has(token),
  );
  const matchedKeyword = allQueryTokens.filter((token) =>
    prepared.keywordSet.has(token),
  );
  const querySize = allQueryTokens.length;
  const vocabularyScore =
    querySize === 0 ? 0 : 6 * clampUnit(matchedVocabulary.length / querySize);
  const keywordScore =
    querySize === 0 ? 0 : 4 * clampUnit(matchedKeyword.length / querySize);

  const penalty = failurePenalty(
    requiredSignatures,
    prepared as PreparedDocument<SearchableDocument>,
  );

  const score =
    purposeScore + constraintScore + vocabularyScore + keywordScore - penalty;

  const matchedConstraintTexts = query.requiredConstraints.filter(
    (_constraint, index) => {
      const required = requiredSignatures[index];
      return (
        required !== undefined &&
        evaluateConstraint(required, prepared.constraintSignature).satisfied
      );
    },
  );

  const warnings = documentFields(prepared.document).failureModes.filter(
    (failureMode) => {
      const signature = signatureOf([failureMode]);
      return requiredSignatures.some((required) => {
        for (const token of required.positive) {
          if (!prepared.constraintSignature.positive.has(token)) {
            if (signature.negative.has(token)) {
              return true;
            }
          }
        }
        for (const token of required.negative) {
          if (
            !prepared.constraintSignature.negative.has(token) &&
            signature.positive.has(token)
          ) {
            return true;
          }
        }
        return false;
      });
    },
  );

  const explanationSummary = [
    `${matchedPurposeTokens.length} purpose terms`,
    requiredSignatures.length > 0
      ? `${satisfiedCount}/${requiredSignatures.length} constraints`
      : "no constraint probe",
    matchedVocabulary.length > 0
      ? `${matchedVocabulary.length} vocabulary terms`
      : "no vocabulary overlap",
    warnings.length > 0 ? `${warnings.length} failure warnings` : "no warnings",
  ].join(", ");

  return {
    document: prepared.document,
    index: prepared.index,
    score,
    explanation: {
      matchedPurposeTerms: contentTerms(matchedPurposeTokens),
      matchedConstraints: matchedConstraintTexts,
      matchedVocabulary: contentTerms(matchedVocabulary),
      matchedFailureWarnings: warnings,
      summary: `Matched ${explanationSummary}.`,
    },
  };
}

function sortScored<T extends SearchableDocument>(
  scored: readonly ScoredDocument<T>[],
): RankedMatch<T>[] {
  return [...scored]
    .sort((left, right) => {
      if (right.score !== left.score) {
        return right.score - left.score;
      }
      return left.index - right.index;
    })
    .map((entry, index) => ({
      document: entry.document,
      score: entry.score,
      rank: index + 1,
      explanation: entry.explanation,
    }));
}

/**
 * Purpose-first search: scores structural purpose, required constraints,
 * vocabulary, and a small keyword component, then subtracts documented
 * constraint failures. Field vocabulary carries little weight, so a method
 * from another field still ranks when its structure matches.
 */
export function rankPurposeSearch<T extends SearchableDocument>(
  query: string | SearchQuery,
  docs: readonly T[],
): RankedMatch<T>[] {
  const normalized = normalizeQuery(query);
  const corpus = prepareCorpus(docs);
  const scored = corpus.documents.map((prepared) =>
    scoreDocument(normalized, prepared, corpus),
  );
  return sortScored(scored);
}

/**
 * Plain keyword baseline used only for offline comparison (11.07). Scores raw
 * query-word overlap in title and body; it has no purpose, constraint, or
 * failure-mode awareness.
 */
export function rankPlainKeywordSearch<T extends SearchableDocument>(
  queryText: string,
  docs: readonly T[],
): RankedMatch<T>[] {
  const corpus = prepareCorpus(docs);
  const total = corpus.documents.length;
  const queryTokens = [...new Set(tokenize(queryText))];
  const scored = corpus.documents.map((prepared) => {
    let score = 0;
    for (const token of queryTokens) {
      const weight = idfWeight(token, corpus.df, total);
      if (prepared.titleSet.has(token)) {
        score += weight * 2.5;
      } else if (prepared.keywordSet.has(token)) {
        score += weight;
      }
    }
    return {
      document: prepared.document,
      index: prepared.index,
      score,
      explanation: {
        matchedPurposeTerms: [] as string[],
        matchedConstraints: [] as string[],
        matchedVocabulary: [] as string[],
        matchedFailureWarnings: [] as string[],
        summary: `Plain keyword score ${score.toFixed(3)} with no structural checks.`,
      },
    };
  });
  return sortScored(scored);
}

/**
 * Visible explanation for 11.03. Names the shared purpose terms, satisfied
 * constraints, shared vocabulary, and failure warnings that drove a match.
 */
export function explainMatch(
  query: string | SearchQuery,
  doc: SearchableDocument,
): MatchExplanation {
  const normalized = normalizeQuery(query);
  const fields = documentFields(doc);
  const docPurposeTokens = tokenize(`${doc.title} ${doc.purpose}`);
  const docPurposeSet = new Set(docPurposeTokens);
  const docSignature = signatureOf(fields.constraints);
  const docVocabulary = new Set(
    tokenize([...fields.originalTerms, ...fields.projectVocabulary].join(" ")),
  );
  const queryTokens = [
    ...new Set(tokenize([normalized.text, normalized.purposeText].join(" "))),
  ];
  const matchedPurposeTokens = queryTokens.filter((token) =>
    docPurposeSet.has(token),
  );
  const matchedVocabulary = queryTokens.filter((token) =>
    docVocabulary.has(token),
  );
  const matchedConstraints: string[] = [];
  const warnings: string[] = [];
  for (const constraint of normalized.requiredConstraints) {
    const required = signatureOf([constraint]);
    const outcome = evaluateConstraint(required, docSignature);
    if (outcome.satisfied) {
      matchedConstraints.push(constraint);
    }
    for (const failureMode of fields.failureModes) {
      const failure = signatureOf([failureMode]);
      const contradictsPositive = [...required.positive].some(
        (token) =>
          !docSignature.positive.has(token) && failure.negative.has(token),
      );
      const contradictsNegative = [...required.negative].some(
        (token) =>
          !docSignature.negative.has(token) && failure.positive.has(token),
      );
      if (contradictsPositive || contradictsNegative) {
        warnings.push(failureMode);
      }
    }
  }
  const summaryParts = [
    matchedPurposeTokens.length > 0
      ? `purpose terms ${contentTerms(matchedPurposeTokens, 4).join(", ")}`
      : "no shared purpose terms",
    normalized.requiredConstraints.length > 0
      ? `${matchedConstraints.length}/${normalized.requiredConstraints.length} constraints`
      : "no constraint probe",
    matchedVocabulary.length > 0
      ? `shared vocabulary ${contentTerms(matchedVocabulary, 3).join(", ")}`
      : "no shared vocabulary",
    warnings.length > 0
      ? `${warnings.length} failure warnings`
      : "no failure warnings",
  ];
  return {
    matchedPurposeTerms: contentTerms(matchedPurposeTokens),
    matchedConstraints,
    matchedVocabulary: contentTerms(matchedVocabulary),
    matchedFailureWarnings: [...new Set(warnings)],
    summary: `Match ${summaryParts.join("; ")}.`,
  };
}
