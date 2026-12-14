/**
 * Package 11.06: repeatable search benchmark corpus.
 *
 * The corpus mixes:
 * - real reusable records from `fixtures/handoff/scenario.json`,
 * - cross-field methods whose vocabulary differs from the query that should
 *   retrieve them while purpose and constraints stay equivalent,
 * - misleading analogies that share surface keywords with a query but violate
 *   a required constraint,
 * - at least 1,000 deterministic distractors across scientific and
 *   engineering fields.
 *
 * Generation is seeded and contains no `Math.random`, so repeated builds are
 * byte-identical.
 */

export interface CorpusDocument {
  key: string;
  kind: "method" | "tool" | "attempt" | "evidence" | "question" | "result";
  title: string;
  body: string;
  purpose: string;
  constraints: string[];
  failureModes: string[];
  originalTerms: string[];
  projectVocabulary: string[];
  citations: string[];
  field: string;
  isDistractor: boolean;
  isFalseAnalogy: boolean;
}

export interface CorpusQuery {
  id: string;
  queryText: string;
  targetPurpose: string;
  requiredConstraints: string[];
  expectedKeys: string[];
  rejectedFalseAnalogyKeys: string[];
  plainKeywordBaselineMisses: boolean;
}

export interface SearchBenchmarkCorpus {
  documents: CorpusDocument[];
  queries: CorpusQuery[];
}

/** One query that must retrieve a method written in another field's dialect. */
export interface CrossFieldRenamedPair {
  queryId: string;
  sourceMethodKey: string;
  sourceField: string;
  targetField: string;
  sharedStructuralTerms: string[];
}

const COVERAGE_PURPOSE =
  "Measure the total unique extent covered by overlapping intervals, counting shared regions once rather than per interval.";

const COVERAGE_CONSTRAINTS = [
  "half-open endpoints of measure zero",
  "one shared linear coordinate",
  "preserves union measure and discards multiplicity",
  "deterministic sorted sweep in one pass",
];

const COST_CONSTRAINTS = [
  "cumulative cost accumulated per supplying interval",
  "multiplicity preserved, no substitution of union coverage",
  "one shared linear coordinate",
];

const FIXTURE = "fixtures/handoff/scenario.json";

function baseDocument(
  values: Omit<CorpusDocument, "isDistractor" | "isFalseAnalogy">,
  flags: { isDistractor?: boolean; isFalseAnalogy?: boolean } = {},
): CorpusDocument {
  return {
    ...values,
    isDistractor: flags.isDistractor ?? false,
    isFalseAnalogy: flags.isFalseAnalogy ?? false,
  };
}

const fixtureDocuments: CorpusDocument[] = [
  baseDocument({
    key: "q-unique-time",
    kind: "question",
    title: "How much time is uniquely occupied when intervals overlap?",
    body: "Activities occupy half-open intervals [start, end). Overlapping time counts once. Find the total unique occupied time.",
    purpose:
      "Find total unique occupied extent when overlapping half-open intervals share regions.",
    constraints: [
      "half-open endpoints of measure zero",
      "one shared linear coordinate",
    ],
    failureModes: [],
    originalTerms: ["unique occupied time", "overlap", "interval"],
    projectVocabulary: ["time", "occupancy"],
    citations: [`${FIXTURE}#q-unique-time`],
    field: "time",
  }),
  baseDocument({
    key: "method-merge",
    kind: "method",
    title: "Merge overlapping half-open intervals",
    body: "Sort by start, sweep once merging overlapping or touching intervals, then sum the merged lengths. This preserves union measure and discards multiplicity. It does not measure cumulative cost, where an overlap may be paid for more than once.",
    purpose:
      "Measure total unique occupied extent of overlapping half-open intervals, counting shared regions once.",
    constraints: COVERAGE_CONSTRAINTS,
    failureModes: [
      "does not measure cumulative cost when overlaps are paid per supplier",
      "unstable when endpoints are closed instead of half-open",
    ],
    originalTerms: ["intervals", "half-open", "union measure", "multiplicity"],
    projectVocabulary: ["time occupancy", "sweep"],
    citations: [`${FIXTURE}#method-merge`],
    field: "time",
  }),
  baseDocument({
    key: "tool-sweep",
    kind: "tool",
    title: "Deterministic interval sweep",
    body: "Input: half-open intervals. Sort by start then end, merge overlapping or touching intervals, and output the merged intervals with both union length and naive sum so the two quantities are never confused.",
    purpose:
      "Provide a deterministic sorted sweep that merges overlapping half-open intervals and reports union measure separately from the naive sum.",
    constraints: [
      "accepts half-open endpoints of measure zero",
      "one shared linear coordinate",
      "preserves union measure and discards multiplicity",
      "one deterministic sorted sweep in a single pass",
    ],
    failureModes: [
      "does not measure cumulative cost when overlaps are charged per supplier",
      "requires every input on one coordinate, so it is unsupported across two axes",
    ],
    originalTerms: ["interval sweep", "merged intervals", "naive sum"],
    projectVocabulary: ["tool", "deterministic", "union length"],
    citations: [`${FIXTURE}#tool-sweep`],
    field: "time",
  }),
  baseDocument({
    key: "evidence-merge",
    kind: "evidence",
    title: "Worked merge example",
    body: "[0, 10), [5, 15) and [20, 25) merge to [0, 15) and [20, 25). Union length is 15 + 5 = 20, while the naive sum is 25.",
    purpose:
      "Show a worked union measurement for three overlapping half-open intervals on one coordinate.",
    constraints: [
      "half-open endpoints of measure zero",
      "one shared linear coordinate",
      "preserves union measure and discards multiplicity",
    ],
    failureModes: [
      "does not measure cumulative cost when overlaps are paid per supplier",
    ],
    originalTerms: ["worked example", "union length", "naive sum"],
    projectVocabulary: ["evidence", "merge"],
    citations: [`${FIXTURE}#evidence-merge`],
    field: "time",
  }),
  baseDocument({
    key: "attempt-naive-sum",
    kind: "attempt",
    title: "Failed attempt: sum lengths naively",
    body: "For [0, 10) and [5, 15) the naive sum is 10 + 10 = 20, but the overlapping 5 is counted twice and true unique occupancy is 15. The method fails whenever intervals overlap.",
    purpose:
      "Sum interval lengths to approximate unique occupied extent without handling overlap.",
    constraints: [
      "assumes intervals never overlap",
      "one shared linear coordinate",
    ],
    failureModes: [
      "counts shared regions twice and breaks union coverage",
      "overcounts whenever intervals overlap",
    ],
    originalTerms: ["naive sum", "double counting", "overlap"],
    projectVocabulary: ["attempt", "failed method"],
    citations: [`${FIXTURE}#attempt-naive-sum`],
    field: "time",
  }),
  baseDocument({
    key: "result-time",
    kind: "result",
    title: "Unique occupied time for the worked example",
    body: "Unique occupied time is 20, not the naive sum 25. Sorting and merging removes the double-counted overlap.",
    purpose:
      "Report total unique occupied extent for the worked overlapping interval example.",
    constraints: [
      "half-open endpoints of measure zero",
      "one shared linear coordinate",
      "preserves union measure and discards multiplicity",
    ],
    failureModes: ["stale if the underlying intervals are corrected"],
    originalTerms: ["unique occupied time", "worked example"],
    projectVocabulary: ["result", "time"],
    citations: [`${FIXTURE}#result-time`],
    field: "time",
  }),
  baseDocument({
    key: "method-distance",
    kind: "method",
    title: "Merged covered length on a line",
    body: "Apply the same sweep to line segments. The preserved property is covered length regardless of multiplicity. It requires one shared linear coordinate and endpoints that are half-open or of measure zero.",
    purpose:
      "Measure total unique covered distance along one line, counting shared segments once.",
    constraints: [
      "one shared linear coordinate",
      "endpoints are half-open or of measure zero",
      "preserves union measure and discards multiplicity",
      "deterministic sorted sweep in one pass",
    ],
    failureModes: [
      "does not measure cumulative cost when crews bill per stretch",
      "unsupported for segments that are not on one shared line",
    ],
    originalTerms: ["covered length", "line segments", "overlap"],
    projectVocabulary: ["distance", "coverage"],
    citations: [`${FIXTURE}#method-distance`],
    field: "distance",
  }),
  baseDocument({
    key: "result-distance",
    kind: "result",
    title: "Covered length example on a line",
    body: "Segments [100, 130), [120, 150) and [200, 210) metres merge to a covered length of 50 + 10 = 60 metres. The naive sum 70 double-counts the 10-metre overlap.",
    purpose:
      "Report total covered distance for overlapping line segments on one coordinate.",
    constraints: [
      "one shared linear coordinate",
      "endpoints are half-open or of measure zero",
      "preserves union measure and discards multiplicity",
    ],
    failureModes: ["stale if the segment endpoints are corrected"],
    originalTerms: ["covered length", "metres", "overlap"],
    projectVocabulary: ["result", "distance"],
    citations: [`${FIXTURE}#result-distance`],
    field: "distance",
  }),
  baseDocument({
    key: "attempt-cumulative-cost",
    kind: "attempt",
    title: "Counterexample: union is not cumulative cost",
    body: "Two crews each charge for their own stretch: [0, 10) and [5, 15) cost 10 + 10, plus 5 for [20, 25), giving cumulative cost 25. Union coverage is 20. Using union for cumulative cost undercounts overlaps that are paid for twice; coverage questions need union, cost questions need sum.",
    purpose:
      "Compute cumulative cost summed per supplying interval, preserving multiplicity where shared periods are charged once per supplier.",
    constraints: [
      "cumulative cost is charged per supplying interval",
      "multiplicity is preserved, no substitution of union coverage",
      "one shared linear coordinate",
    ],
    failureModes: [
      "undercounts if union coverage replaces cumulative cost",
      "overcounts if a supplier bills the same stretch twice",
    ],
    originalTerms: ["cumulative cost", "union coverage", "paid twice"],
    projectVocabulary: ["cost", "counterexample"],
    citations: [`${FIXTURE}#attempt-cumulative-cost`],
    field: "distance",
  }),
  baseDocument({
    key: "result-roster-corrected",
    kind: "result",
    title: "Private dependent result from corrected input",
    body: "Unique occupancy recomputed from the corrected private input; this dependent output differs from the output produced by the original input. Values are withheld from public descriptions.",
    purpose:
      "Recompute the dependent unique occupied extent from the corrected private input.",
    constraints: [
      "recomputed after a corrected input",
      "depends on corrected interval endpoints",
      "preserves union measure and discards multiplicity",
    ],
    failureModes: ["stale if the corrected input changes again"],
    originalTerms: ["corrected input", "dependent result", "unique occupancy"],
    projectVocabulary: ["roster", "recompute"],
    citations: [`${FIXTURE}#result-roster-corrected`],
    field: "roster",
  }),
  baseDocument({
    key: "result-inspired-days",
    kind: "result",
    title: "Distinct days with at least one event",
    body: "Count distinct calendar-day labels containing at least one event, using its own label set. Inspired by forgetting multiplicity, but it does not depend on interval endpoints or merge outputs, so correcting those inputs does not affect this result.",
    purpose: "Count distinct calendar-day labels with at least one event.",
    constraints: [
      "counts distinct day labels only",
      "no dependency on interval endpoints",
    ],
    failureModes: ["does not recompute when interval endpoints are corrected"],
    originalTerms: ["distinct days", "calendar labels"],
    projectVocabulary: ["calendar", "count"],
    citations: [`${FIXTURE}#result-inspired-days`],
    field: "distance",
  }),
];

const crossFieldMethods: CorpusDocument[] = [
  baseDocument({
    key: "method-scheduling-union",
    kind: "method",
    title: "Coalesce overlapping shift windows into one roster span",
    body: "Sort shifts by start, sweep once merging overlapping or touching duty windows, then total the merged duration. The roster preserves union measure and discards multiplicity; it does not price overtime where a shift is paid per supplier.",
    purpose:
      "Measure total unique rostered duration covered by overlapping shift windows, counting shared windows once.",
    constraints: [
      "shift windows are half-open endpoints of measure zero",
      "all shifts share one linear coordinate on the roster",
      "preserves union measure and discards multiplicity",
      "deterministic sorted sweep in one pass",
    ],
    failureModes: [
      "does not measure cumulative pay when overlapping shifts are paid separately",
      "unstable when shift endpoints are closed instead of half-open",
    ],
    originalTerms: ["shift windows", "roster coverage", "duty periods"],
    projectVocabulary: ["scheduling", "roster"],
    citations: [`${FIXTURE}#method-merge`],
    field: "scheduling",
  }),
  baseDocument({
    key: "method-billing-union",
    kind: "method",
    title: "Roll up overlapping billing cycles into one billed span",
    body: "Sort invoice cycles by start, sweep once merging overlapping or touching cycles, then total the merged period. The rollup preserves union measure and discards multiplicity; it does not compute cumulative cost where each cycle is billed per supplier.",
    purpose:
      "Measure total unique billed period covered by overlapping invoice cycles, counting shared cycles once.",
    constraints: [
      "invoice cycles are half-open endpoints of measure zero",
      "one shared linear coordinate on the billing calendar",
      "preserves union measure and discards multiplicity",
      "deterministic sorted sweep in one pass",
    ],
    failureModes: [
      "does not measure cumulative cost when charges are billed per cycle",
      "unstable when invoice endpoints are closed instead of half-open",
    ],
    originalTerms: ["invoice cycles", "billing calendar", "billed period"],
    projectVocabulary: ["finance", "billing"],
    citations: [`${FIXTURE}#method-merge`],
    field: "finance",
  }),
  baseDocument({
    key: "method-audio-band",
    kind: "method",
    title: "Merge overlapping frequency bands into one audible span",
    body: "Sort frequency bands by lower edge, sweep once merging overlapping or touching bands, then total the merged bandwidth. The result preserves union measure and discards multiplicity; it does not measure loudness when a band is summed per source.",
    purpose:
      "Measure total unique audible bandwidth covered by overlapping frequency bands, counting shared bands once.",
    constraints: [
      "frequency bands are half-open endpoints of measure zero",
      "one shared linear coordinate along the spectrum",
      "preserves union measure and discards multiplicity",
      "deterministic sorted sweep in one pass",
    ],
    failureModes: [
      "does not measure loudness when bands are summed per source",
      "unstable when band endpoints are closed instead of half-open",
    ],
    originalTerms: ["frequency bands", "audible bandwidth", "spectrum"],
    projectVocabulary: ["acoustics", "band"],
    citations: [`${FIXTURE}#method-merge`],
    field: "acoustics",
  }),
];

const falseAnalogies: CorpusDocument[] = [
  baseDocument(
    {
      key: "false-sum-lengths",
      kind: "method",
      title: "Sum interval lengths to measure occupied time",
      body: "Total occupied time is the sum of every interval length. Overlapping intervals each contribute their full length, so the overlap is counted twice and unique time is never recovered.",
      purpose: "Measure occupied time by summing every interval length.",
      constraints: [
        "assumes intervals never overlap",
        "one shared linear coordinate",
      ],
      failureModes: [
        "counts shared regions twice and breaks union coverage",
        "overcounts whenever intervals overlap",
      ],
      originalTerms: ["occupied time", "interval lengths", "sum"],
      projectVocabulary: ["time", "keyword analogy"],
      citations: [`${FIXTURE}#attempt-naive-sum`],
      field: "time",
    },
    { isFalseAnalogy: true },
  ),
  baseDocument(
    {
      key: "false-bounding-extent",
      kind: "method",
      title: "Measure coverage from the earliest start to the latest end",
      body: "Take the smallest start and the largest end across all overlapping intervals and report that difference as unique occupied coverage. Gaps between disjoint intervals are ignored.",
      purpose:
        "Measure occupied extent from the smallest start to the largest end of the intervals.",
      constraints: [
        "single bounding range from first start to last end",
        "one shared linear coordinate",
      ],
      failureModes: [
        "includes uncovered gaps between disjoint spans",
        "overcounts unique extent whenever intervals are sparse",
      ],
      originalTerms: ["bounding range", "occupied extent", "coverage"],
      projectVocabulary: ["geometry", "keyword analogy"],
      citations: ["bench:false-bounding-extent"],
      field: "geometry",
    },
    { isFalseAnalogy: true },
  ),
  baseDocument(
    {
      key: "false-average-overlap",
      kind: "method",
      title: "Average pairwise overlap to estimate occupied time",
      body: "Estimate total unique occupied time from the average pairwise overlap of overlapping intervals and multiply by the interval count.",
      purpose:
        "Estimate total unique occupied time from average pairwise overlap between intervals.",
      constraints: [
        "approximate sampling of pairwise overlap",
        "one shared linear coordinate",
      ],
      failureModes: [
        "ignores multiplicity in the union",
        "has no deterministic sweep and is approximate",
      ],
      originalTerms: ["average overlap", "estimated time", "unique occupancy"],
      projectVocabulary: ["statistics", "keyword analogy"],
      citations: ["bench:false-average-overlap"],
      field: "statistics",
    },
    { isFalseAnalogy: true },
  ),
  baseDocument(
    {
      key: "false-midpoint-distance",
      kind: "method",
      title: "Distance between segment midpoints as covered length",
      body: "Covered distance equals the distance between the first and last segment midpoint when segments overlap on a line.",
      purpose:
        "Derive covered distance from segment midpoint distance along a line.",
      constraints: [
        "approximate midpoint difference",
        "endpoints are not required",
      ],
      failureModes: [
        "does not preserve union measure",
        "fails when segments overlap or vary in length",
      ],
      originalTerms: ["midpoint distance", "covered length", "overlap"],
      projectVocabulary: ["distance", "keyword analogy"],
      citations: ["bench:false-midpoint-distance"],
      field: "geometry",
    },
    { isFalseAnalogy: true },
  ),
  baseDocument(
    {
      key: "false-integer-steps",
      kind: "method",
      title: "Count integer steps inside each interval",
      body: "Walk each interval and count integer steps as unique occupied time, treating closed integer endpoints as occupied points.",
      purpose:
        "Count integer steps inside overlapping intervals to measure occupied time.",
      constraints: ["discrete integer slots only", "closed integer endpoints"],
      failureModes: [
        "breaks for continuous endpoints",
        "counts closed touching endpoints twice",
      ],
      originalTerms: ["integer steps", "discrete slots"],
      projectVocabulary: ["discrete math", "keyword analogy"],
      citations: ["bench:false-integer-steps"],
      field: "statistics",
    },
    { isFalseAnalogy: true },
  ),
  baseDocument(
    {
      key: "false-hash-overlap",
      kind: "method",
      title: "Detect overlapping intervals with hash buckets",
      body: "Hash every interval start into buckets to detect overlapping or intersecting intervals quickly, then report the bucket count as coverage.",
      purpose:
        "Detect overlapping intervals with hash buckets and report bucket counts.",
      constraints: [
        "hash buckets keyed by start",
        "input order is not preserved",
      ],
      failureModes: [
        "detects overlap without measuring union extent",
        "unstable for unsorted input",
      ],
      originalTerms: ["hash buckets", "overlap detection"],
      projectVocabulary: ["algorithms", "keyword analogy"],
      citations: ["bench:false-hash-overlap"],
      field: "statistics",
    },
    { isFalseAnalogy: true },
  ),
  baseDocument(
    {
      key: "false-closed-endpoints",
      kind: "method",
      title: "Merge closed endpoints without a half-open convention",
      body: "Merge overlapping intervals while keeping both endpoints closed, so touching intervals such as [0, 5] and [5, 10] count the shared endpoint twice.",
      purpose:
        "Measure unique occupied time by merging intervals with closed endpoints.",
      constraints: [
        "closed endpoints are included",
        "touching intervals count twice",
      ],
      failureModes: [
        "overcounts touching intervals",
        "breaks half-open endpoint assumptions",
      ],
      originalTerms: ["closed endpoints", "touching intervals"],
      projectVocabulary: ["interval arithmetic", "keyword analogy"],
      citations: ["bench:false-closed-endpoints"],
      field: "time",
    },
    { isFalseAnalogy: true },
  ),
  baseDocument(
    {
      key: "false-sorted-assumption",
      kind: "method",
      title: "Assume sorted input and skip the sweep",
      body: "Read overlapping intervals in the order given, assume they are already sorted, and merge adjacent pairs without a deterministic sweep.",
      purpose:
        "Measure unique occupied time by merging adjacent overlapping intervals without sorting.",
      constraints: ["input is assumed sorted", "no explicit sort or sweep"],
      failureModes: [
        "fails when intervals are unsorted",
        "nondeterministic for equal starts",
      ],
      originalTerms: ["assumed order", "adjacent merge"],
      projectVocabulary: ["time", "keyword analogy"],
      citations: ["bench:false-sorted-assumption"],
      field: "time",
    },
    { isFalseAnalogy: true },
  ),
  baseDocument(
    {
      key: "false-min-max-union",
      kind: "method",
      title: "Union length as max end minus min start",
      body: "Report the largest interval end minus the smallest interval start as the union length for all overlapping intervals.",
      purpose:
        "Measure union length from the maximum end and minimum start of intervals.",
      constraints: ["single bounding range", "one shared linear coordinate"],
      failureModes: [
        "includes gaps between disjoint intervals",
        "overcounts uncovered spans",
      ],
      originalTerms: ["union length", "min start", "max end"],
      projectVocabulary: ["geometry", "keyword analogy"],
      citations: ["bench:false-min-max-union"],
      field: "geometry",
    },
    { isFalseAnalogy: true },
  ),
  baseDocument(
    {
      key: "false-union-as-cost",
      kind: "method",
      title: "Total cumulative cost equals union coverage",
      body: "Because an overlap is covered only once, charge cumulative cost on the union coverage. Overlapping periods paid twice by two crews are ignored.",
      purpose:
        "Set cumulative cost equal to union coverage for overlapping intervals.",
      constraints: [
        "cumulative cost equals union coverage",
        "multiplicity ignored by design",
      ],
      failureModes: [
        "undercounts overlaps that are paid twice",
        "confuses coverage with cumulative cost",
      ],
      originalTerms: ["cumulative cost", "union coverage", "paid twice"],
      projectVocabulary: ["cost", "keyword analogy"],
      citations: [`${FIXTURE}#assume-union-is-cost`],
      field: "distance",
    },
    { isFalseAnalogy: true },
  ),
  baseDocument(
    {
      key: "false-closed-endpoints-cost",
      kind: "method",
      title: "Charge each closed endpoint pair once",
      body: "Charge cumulative cost once per closed endpoint pair and call the result union coverage, ignoring that each supplier bills its own stretch.",
      purpose:
        "Charge cumulative cost once per closed endpoint pair for overlapping work.",
      constraints: [
        "closed endpoints for charging",
        "union coverage used as cost",
      ],
      failureModes: [
        "undercounts per-interval charges",
        "fails when two suppliers overlap",
      ],
      originalTerms: ["endpoint charge", "cumulative cost"],
      projectVocabulary: ["cost", "keyword analogy"],
      citations: ["bench:false-closed-endpoints-cost"],
      field: "finance",
    },
    { isFalseAnalogy: true },
  ),
  baseDocument(
    {
      key: "false-overlap-percentage",
      kind: "method",
      title: "Overlap percentage times total duration",
      body: "Estimate unique occupied time as the average overlap percentage multiplied by total duration, sampling a few overlapping interval pairs.",
      purpose:
        "Estimate occupied time from an average overlap percentage and total duration.",
      constraints: ["average overlap percentage", "approximate estimate"],
      failureModes: ["ignores multiplicity", "no deterministic sweep"],
      originalTerms: ["overlap percentage", "total duration"],
      projectVocabulary: ["statistics", "keyword analogy"],
      citations: ["bench:false-overlap-percentage"],
      field: "statistics",
    },
    { isFalseAnalogy: true },
  ),
  baseDocument(
    {
      key: "false-spectral-max",
      kind: "method",
      title: "Audible coverage equals the widest single band",
      body: "Report the widest frequency band as the total audible coverage and ignore where bands overlap across the spectrum.",
      purpose:
        "Measure audible coverage from the widest single frequency band.",
      constraints: ["widest band only", "frequency bands compared by width"],
      failureModes: [
        "does not merge overlapping bands",
        "undercounts shared spectrum",
      ],
      originalTerms: ["audible coverage", "widest band"],
      projectVocabulary: ["acoustics", "keyword analogy"],
      citations: ["bench:false-spectral-max"],
      field: "acoustics",
    },
    { isFalseAnalogy: true },
  ),
  baseDocument(
    {
      key: "false-route-perimeter",
      kind: "method",
      title: "Route coverage from the convex hull length",
      body: "Approximate covered driving distance along a delivery route from the convex hull length of all route segment endpoints between bounds.",
      purpose:
        "Approximate route coverage from the convex hull length of delivery segments.",
      constraints: ["convex hull length", "route bounds approximated"],
      failureModes: [
        "includes gaps outside delivered segments",
        "does not preserve union measure",
      ],
      originalTerms: ["route coverage", "convex hull", "delivery distance"],
      projectVocabulary: ["routing", "keyword analogy"],
      citations: ["bench:false-route-perimeter"],
      field: "routing",
    },
    { isFalseAnalogy: true },
  ),
  baseDocument(
    {
      key: "false-shift-sum",
      kind: "method",
      title: "Roster coverage is the sum of shift durations",
      body: "Add every shift duration in the roster to report total covered time, assuming overlapping shifts never overlap in practice.",
      purpose: "Measure roster coverage by summing every shift duration.",
      constraints: ["sums shift durations", "assumes shifts never overlap"],
      failureModes: [
        "counts shared shifts twice",
        "overcounts overlapping shifts",
      ],
      originalTerms: ["roster coverage", "shift durations"],
      projectVocabulary: ["scheduling", "keyword analogy"],
      citations: ["bench:false-shift-sum"],
      field: "scheduling",
    },
    { isFalseAnalogy: true },
  ),
  baseDocument(
    {
      key: "false-invoice-max",
      kind: "method",
      title: "Billed coverage is the longest invoice cycle",
      body: "Report the longest invoice cycle as uniquely covered billing time and ignore overlapping invoice cycles shorter than it.",
      purpose: "Measure billed coverage from the longest single invoice cycle.",
      constraints: [
        "longest invoice cycle only",
        "invoice cycles compared by length",
      ],
      failureModes: [
        "does not merge overlapping cycles",
        "undercounts shared billing periods",
      ],
      originalTerms: ["invoice cycle", "billed coverage"],
      projectVocabulary: ["finance", "keyword analogy"],
      citations: ["bench:false-invoice-max"],
      field: "finance",
    },
    { isFalseAnalogy: true },
  ),
  baseDocument(
    {
      key: "false-stale-result",
      kind: "result",
      title: "Reuse the original result after an input correction",
      body: "Keep the unique occupancy result computed from the original private input after the corrected input arrives, because the dependent output is assumed unchanged.",
      purpose:
        "Report the dependent unique occupancy result from the original input after correction.",
      constraints: [
        "reuses the original result",
        "assumes the input is unchanged",
      ],
      failureModes: [
        "stale when the corrected input differs",
        "does not recompute dependent results",
      ],
      originalTerms: ["original result", "corrected input", "stale output"],
      projectVocabulary: ["recompute", "keyword analogy"],
      citations: [`${FIXTURE}#result-roster-original`],
      field: "roster",
    },
    { isFalseAnalogy: true },
  ),
  baseDocument(
    {
      key: "false-monte-carlo",
      kind: "method",
      title: "Estimate coverage by random sampling",
      body: "Sample random points inside overlapping intervals to estimate unique occupied time and coverage without a deterministic sweep.",
      purpose:
        "Estimate unique occupied coverage by sampling random points inside intervals.",
      constraints: ["approximate random sampling", "sample count bounded"],
      failureModes: [
        "not deterministic between runs",
        "misses small overlapping regions",
      ],
      originalTerms: ["random sampling", "estimated coverage"],
      projectVocabulary: ["statistics", "keyword analogy"],
      citations: ["bench:false-monte-carlo"],
      field: "statistics",
    },
    { isFalseAnalogy: true },
  ),
];

const queries: CorpusQuery[] = [
  {
    id: "q-unique-time",
    queryText:
      "How much unique time is occupied when intervals overlap and each shared region must be counted once?",
    targetPurpose: COVERAGE_PURPOSE,
    requiredConstraints: COVERAGE_CONSTRAINTS,
    expectedKeys: ["method-merge", "method-distance", "tool-sweep"],
    rejectedFalseAnalogyKeys: [
      "false-sum-lengths",
      "false-bounding-extent",
      "false-average-overlap",
      "false-min-max-union",
    ],
    plainKeywordBaselineMisses: true,
  },
  {
    id: "q-distance-routing",
    queryText:
      "How much driving distance along the delivery route is covered when route segments overlap between bounds?",
    targetPurpose: COVERAGE_PURPOSE,
    requiredConstraints: COVERAGE_CONSTRAINTS,
    expectedKeys: [
      "method-scheduling-union",
      "method-distance",
      "method-merge",
    ],
    rejectedFalseAnalogyKeys: [
      "false-route-perimeter",
      "false-midpoint-distance",
      "false-bounding-extent",
      "false-shift-sum",
    ],
    plainKeywordBaselineMisses: true,
  },
  {
    id: "q-audible-spectrum",
    queryText:
      "How much of the continuous recording is uniquely covered when detector windows overlap in the audible spectrum?",
    targetPurpose: COVERAGE_PURPOSE,
    requiredConstraints: COVERAGE_CONSTRAINTS,
    expectedKeys: ["method-billing-union", "method-merge"],
    rejectedFalseAnalogyKeys: [
      "false-spectral-max",
      "false-invoice-max",
      "false-average-overlap",
    ],
    plainKeywordBaselineMisses: true,
  },
  {
    id: "q-floor-plan-perimeter",
    queryText:
      "How much floor-plan perimeter length is uniquely covered when measured wall segments overlap along the drawing?",
    targetPurpose: COVERAGE_PURPOSE,
    requiredConstraints: COVERAGE_CONSTRAINTS,
    expectedKeys: ["method-audio-band", "method-merge", "method-distance"],
    rejectedFalseAnalogyKeys: [
      "false-spectral-max",
      "false-bounding-extent",
      "false-midpoint-distance",
    ],
    plainKeywordBaselineMisses: true,
  },
  {
    id: "q-cumulative-cost",
    queryText:
      "Two crews bill for overlapping hours; what cumulative cost is owed when shared periods are paid twice?",
    targetPurpose:
      "Compute cumulative cost summed per supplying interval, preserving multiplicity where shared regions are charged once per supplier.",
    requiredConstraints: COST_CONSTRAINTS,
    expectedKeys: ["attempt-cumulative-cost"],
    rejectedFalseAnalogyKeys: [
      "false-union-as-cost",
      "false-sum-lengths",
      "false-closed-endpoints-cost",
    ],
    plainKeywordBaselineMisses: false,
  },
  {
    id: "q-corrected-recompute",
    queryText:
      "Which dependent result must be recomputed after a corrected private input changes the unique occupancy?",
    targetPurpose:
      "Recompute dependent results when a corrected input changes a preserved union measure.",
    requiredConstraints: [
      "recomputed after a corrected input",
      "depends on corrected interval endpoints",
      "preserves union measure and discards multiplicity",
    ],
    expectedKeys: ["result-roster-corrected"],
    rejectedFalseAnalogyKeys: ["false-stale-result"],
    plainKeywordBaselineMisses: false,
  },
];

export const CROSS_FIELD_RENAMED_PAIRS: readonly CrossFieldRenamedPair[] = [
  {
    queryId: "q-distance-routing",
    sourceMethodKey: "method-scheduling-union",
    sourceField: "scheduling",
    targetField: "routing",
    sharedStructuralTerms: [
      "overlapping windows",
      "union measure",
      "multiplicity",
    ],
  },
  {
    queryId: "q-audible-spectrum",
    sourceMethodKey: "method-billing-union",
    sourceField: "finance",
    targetField: "acoustics",
    sharedStructuralTerms: [
      "overlapping cycles",
      "union measure",
      "multiplicity",
    ],
  },
  {
    queryId: "q-floor-plan-perimeter",
    sourceMethodKey: "method-audio-band",
    sourceField: "acoustics",
    targetField: "geometry",
    sharedStructuralTerms: [
      "overlapping bands",
      "union measure",
      "multiplicity",
    ],
  },
];

interface FieldBank {
  field: string;
  nouns: readonly string[];
  techniques: readonly string[];
  settings: readonly string[];
  metrics: readonly string[];
  constraints: readonly string[];
  failures: readonly string[];
  terms: readonly string[];
}

const FIELD_BANKS: readonly FieldBank[] = [
  {
    field: "biology",
    nouns: [
      "transcription factor binding",
      "gut microbiome composition",
      "circadian gene expression",
      "tumor suppressor signaling",
      "synaptic vesicle release",
      "photosynthetic electron transport",
      "bacterial quorum sensing",
      "root gravitropism",
      "immune receptor clustering",
      "telomere shortening",
      "prion folding",
      "membrane transport",
    ],
    techniques: [
      "Quantify",
      "Profile",
      "Characterize",
      "Compare",
      "Model",
      "Detect",
      "Calibrate",
      "Screen",
    ],
    settings: [
      "under nutrient stress",
      "across wild populations",
      "in a controlled cohort",
      "with single-cell resolution",
      "at low oxygen",
      "during early development",
      "in a knockout line",
      "across tissue types",
    ],
    metrics: [
      "effect size",
      "expression fold change",
      "binding affinity",
      "population variance",
    ],
    constraints: [
      "a controlled sample cohort is required",
      "batch effects must be estimated separately",
      "cell viability must stay above ninety percent",
      "reagents must remain sterile",
    ],
    failures: [
      "fails when the sample is contaminated",
      "confounded by batch effects",
      "unstable at low oxygen",
      "biased by dissociation stress",
    ],
    terms: ["transcription", "cohort", "assay", "culture", "phenotype"],
  },
  {
    field: "physics",
    nouns: [
      "photon scattering cross section",
      "plasma confinement time",
      "gravitational wave strain",
      "fermion condensate density",
      "qubit decoherence rate",
      "cosmic ray flux",
      "neutrino oscillation phase",
      "thermal conductivity",
      "spin alignment",
      "vacuum polarization",
    ],
    techniques: [
      "Measure",
      "Simulate",
      "Fit",
      "Calibrate",
      "Model",
      "Probe",
      "Reconstruct",
    ],
    settings: [
      "at cryogenic temperature",
      "in a vacuum chamber",
      "near equilibrium",
      "across field strengths",
      "with sub-picosecond timing",
      "at high energy",
    ],
    metrics: [
      "coupling constant",
      "residual error",
      "signal-to-noise ratio",
      "phase shift",
    ],
    constraints: [
      "apparatus must stay below ten kelvin",
      "vacuum pressure must remain very low",
      "calibration must be repeated each run",
      "detector gain must stay stable",
    ],
    failures: [
      "sensitive to thermal drift",
      "confounded by detector noise",
      "fails at high field strength",
      "unstable during warm-up",
    ],
    terms: ["apparatus", "detector", "calibration", "vacuum", "tolerance"],
  },
  {
    field: "scheduling",
    nouns: [
      "hospital shift roster",
      "crew duty rotation",
      "machine maintenance plan",
      "truck loading bay schedule",
      "exam proctor assignment",
      "support queue plan",
      "flight crew pairing",
      "warehouse picking schedule",
    ],
    techniques: ["Optimize", "Plan", "Balance", "Assign", "Sequence", "Review"],
    settings: [
      "across a four-week horizon",
      "under rest minimums",
      "for peak season",
      "with limited headcount",
      "during holiday coverage",
    ],
    metrics: ["staffing gap", "idle hours", "assignment cost", "fill rate"],
    constraints: [
      "no shift may exceed ten hours",
      "rest minimums must be respected",
      "headcount must stay within budget",
      "weekend rotation must be balanced",
    ],
    failures: [
      "breaks under sick leave spikes",
      "unstable with last-minute swaps",
      "violated by manual reassignment",
      "biased toward senior staff",
    ],
    terms: ["roster", "shift", "headcount", "rotation", "overtime"],
  },
  {
    field: "geometry",
    nouns: [
      "convex hull",
      "Voronoi cell decomposition",
      "planar triangulation",
      "polygon vertex ordering",
      "spline curvature",
      "geodesic path on a mesh",
      "ellipse eccentricity",
      "surface normal field",
    ],
    techniques: [
      "Derive",
      "Construct",
      "Compare",
      "Approximate",
      "Classify",
      "Measure",
    ],
    settings: [
      "on a closed surface",
      "in three dimensions",
      "under rigid rotation",
      "with exact rational input",
      "near a degenerate pole",
    ],
    metrics: ["curvature error", "area defect", "turning angle", "hull ratio"],
    constraints: [
      "topology must be preserved",
      "no self-intersection is permitted",
      "the metric must remain Euclidean",
      "vertices must stay in general position",
    ],
    failures: [
      "degenerate at coplanar inputs",
      "breaks for non-manifold meshes",
      "unstable at sharp corners",
      "ambiguous for duplicate vertices",
    ],
    terms: ["vertex", "mesh", "curvature", "topology", "surface"],
  },
  {
    field: "statistics",
    nouns: [
      "confidence interval width",
      "posterior predictive error",
      "regression coefficient drift",
      "survival hazard ratio",
      "variance inflation factor",
      "bootstrap sampling error",
      "model calibration slope",
      "subgroup effect heterogeneity",
    ],
    techniques: [
      "Estimate",
      "Compare",
      "Test",
      "Model",
      "Calibrate",
      "Recheck",
    ],
    settings: [
      "under heavy tails",
      "with missing data",
      "across subgroup strata",
      "at small sample sizes",
      "after weighting",
    ],
    metrics: [
      "standard error",
      "posterior spread",
      "p-value",
      "effect estimate",
    ],
    constraints: [
      "assumptions must be stated explicitly",
      "multiple comparisons must be corrected",
      "sample size must exceed one hundred",
      "missingness must be reported",
    ],
    failures: [
      "invalid when independence is violated",
      "sensitive to outliers",
      "underpowered in small strata",
      "biased by informative missingness",
    ],
    terms: ["posterior", "stratum", "weight", "residual", "assumption"],
  },
  {
    field: "chemistry",
    nouns: [
      "catalyst turnover frequency",
      "solvent polarity index",
      "reaction activation barrier",
      "polymer chain flexibility",
      "electrode oxidation potential",
      "crystal lattice spacing",
      "enzyme inhibition constant",
      "colloid stability",
    ],
    techniques: [
      "Measure",
      "Screen",
      "Optimize",
      "Compare",
      "Model",
      "Characterize",
    ],
    settings: [
      "in aqueous solvent",
      "at room temperature",
      "under inert atmosphere",
      "across pH values",
      "with trace water present",
    ],
    metrics: ["yield", "selectivity", "rate constant", "binding energy"],
    constraints: [
      "reagents must remain anhydrous",
      "temperature must stay within one kelvin",
      "yield must be measured in triplicate",
      "glassware must be passivated",
    ],
    failures: [
      "fails with trace water",
      "sensitive to oxygen exposure",
      "unstable above sixty degrees",
      "biased by residual solvent",
    ],
    terms: ["reagent", "solvent", "yield", "catalyst", "spectrum"],
  },
  {
    field: "acoustics",
    nouns: [
      "reverberation time",
      "speech intelligibility score",
      "sonar echo delay",
      "horn directivity pattern",
      "microphone self-noise floor",
      "room mode spacing",
      "ultrasonic transducer response",
      "concert hall clarity index",
    ],
    techniques: ["Measure", "Estimate", "Model", "Calibrate", "Compare"],
    settings: [
      "in a sealed chamber",
      "at low sound pressure",
      "across octave bands",
      "with a calibrated source",
      "in a reverberant room",
    ],
    metrics: ["decibel level", "impulse response", "absorption coefficient"],
    constraints: [
      "the calibration source must be certified",
      "background noise must stay low",
      "temperature must remain stable",
      "microphone placement must be fixed",
    ],
    failures: [
      "fails in a reverberant room",
      "sensitive to microphone placement",
      "biased by wind noise",
      "unstable at high humidity",
    ],
    terms: ["decibel", "transducer", "reverberation", "spectrum", "impulse"],
  },
  {
    field: "finance",
    nouns: [
      "credit default probability",
      "portfolio drawdown",
      "interest rate sensitivity",
      "invoice settlement delay",
      "cash flow volatility",
      "counterparty exposure",
      "liquidity shortfall",
      "premium pricing model",
    ],
    techniques: [
      "Model",
      "Estimate",
      "Forecast",
      "Stress-test",
      "Compare",
      "Audit",
    ],
    settings: [
      "under rising rates",
      "across quarterly horizons",
      "with limited history",
      "during market stress",
      "after a ratings change",
    ],
    metrics: [
      "value at risk",
      "expected shortfall",
      "default rate",
      "turnover",
    ],
    constraints: [
      "audited statements are required",
      "assumptions must be documented",
      "history must cover five years",
      "positions must be marked daily",
    ],
    failures: [
      "fails in illiquid markets",
      "biased by survivorship",
      "unstable with short history",
      "misses tail events",
    ],
    terms: ["portfolio", "exposure", "liquidity", "valuation", "spread"],
  },
];

/** Small, fast, seedable PRNG. Never uses `Math.random`. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(items: readonly T[], random: () => number): T {
  const index = Math.floor(random() * items.length);
  const value = items[Math.min(index, items.length - 1)];
  if (value === undefined) {
    throw new Error("cannot pick from an empty vocabulary");
  }
  return value;
}

function pickDistinct<T>(
  items: readonly T[],
  count: number,
  random: () => number,
): T[] {
  const chosen: T[] = [];
  let attempts = 0;
  while (chosen.length < count && attempts < count * 8) {
    const candidate = pick(items, random);
    if (!chosen.includes(candidate)) {
      chosen.push(candidate);
    }
    attempts += 1;
  }
  return chosen;
}

function buildDistractors(count: number): CorpusDocument[] {
  const random = mulberry32(0x11_06_5eed);
  const documents: CorpusDocument[] = [];
  for (let index = 0; index < count; index += 1) {
    const bank = FIELD_BANKS[index % FIELD_BANKS.length];
    if (bank === undefined) {
      throw new Error("field bank index out of range");
    }
    const technique = pick(bank.techniques, random);
    const noun = pick(bank.nouns, random);
    const setting = pick(bank.settings, random);
    const metric = pick(bank.metrics, random);
    const constraints = pickDistinct(bank.constraints, 3, random);
    const failures = pickDistinct(bank.failures, 2, random);
    const secondaryNoun = pick(bank.nouns, random);
    const term = pick(bank.terms, random);
    const suffix = String(index + 1).padStart(4, "0");
    documents.push({
      key: `distractor-${suffix}`,
      kind: "evidence",
      title: `${technique} ${noun} ${setting}`,
      body: `${technique} ${noun} ${setting} for one study. Report ${metric} alongside an uncertainty range and the observed ${term}.`,
      purpose: `${technique} ${noun} ${setting} and report the resulting ${metric}.`,
      constraints,
      failureModes: failures,
      originalTerms: [noun, metric, technique.toLowerCase()],
      projectVocabulary: [bank.field, secondaryNoun, term],
      citations: [`bench:${bank.field}:${suffix}`],
      field: bank.field,
      isDistractor: true,
      isFalseAnalogy: false,
    });
  }
  return documents;
}

/** Deterministic benchmark corpus with at least 1,000 distractors by default. */
export function buildSearchBenchmarkCorpus(
  options: { distractorCount?: number } = {},
): SearchBenchmarkCorpus {
  const requested = options.distractorCount ?? 1050;
  const distractorCount = Math.max(1, Math.trunc(requested));
  return {
    documents: [
      ...fixtureDocuments,
      ...crossFieldMethods,
      ...falseAnalogies,
      ...buildDistractors(distractorCount),
    ],
    queries: queries.map((query) => ({
      ...query,
      expectedKeys: [...query.expectedKeys],
      rejectedFalseAnalogyKeys: [...query.rejectedFalseAnalogyKeys],
      requiredConstraints: [...query.requiredConstraints],
    })),
  };
}
