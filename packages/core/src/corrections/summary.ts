import {
  type Id,
  idSchema,
  type RecordKind,
  type Relation,
  type ReviewState,
  type RevisionRef,
  type Visibility,
} from "@furtherwork/contracts";
import type { Tx } from "@furtherwork/db/operations";
import type postgres from "postgres";
import { z } from "zod";
import type { StoredConclusionState } from "../review/service";
import {
  basesOf,
  type CanRead,
  pairsOf,
  parseRequest,
  readerFor,
  revisionKey,
  transact,
} from "./service";

/** One exact revision. `citation` is text that stands on its own. */
export interface CitedRevision {
  ref: RevisionRef;
  kind: RecordKind;
  title: string;
  citation: string;
  /** False once the record has a newer revision. */
  isCurrent: boolean;
}
export interface CompetingAnswer extends CitedRevision {
  /** Null for a result that nobody has put forward as a conclusion. */
  conclusionId: Id | null;
  state: StoredConclusionState | null;
  /** Something it rests on was corrected, so it does not stand for now. */
  pendingRecheck: boolean;
  /** No review decision stands behind it. */
  unreviewed: boolean;
  /** Other answers it disputes. */
  contradicts: RevisionRef[];
}
export interface SupportItem extends CitedRevision {
  /** Null for evidence. */
  conclusionId: Id | null;
  /** The accepted answers, or the question, that this evidence bears on. */
  supports: RevisionRef[];
}
export type Objection =
  | {
      type: "dissent";
      dissentId: Id;
      reviewId: Id;
      /** The revision the dissent is about. */
      against: RevisionRef;
      createdAt: Date;
    }
  | ({ type: "contradiction"; against: RevisionRef } & CitedRevision);
export interface QuestionSummary {
  question: CitedRevision & { body: string };
  competingAnswers: CompetingAnswer[];
  /** Accepted conclusions, best evidenced first, then the evidence. */
  strongestSupport: SupportItem[];
  unresolvedObjections: Objection[];
  failedAttempts: CitedRevision[];
  openGaps: CitedRevision[];
  pendingCorrectionCount: number;
}

interface Node extends CitedRevision {
  projectId: Id;
  visibility: Visibility;
  outcome: string | null;
  recordedAt: number;
}
interface Edge {
  relation: Relation;
  /** True when the link runs from the seed to the node. */
  outgoing: boolean;
  seed: RevisionRef;
  node: Node;
}
interface Conclusion {
  conclusionId: Id;
  state: StoredConclusionState;
  reviewState: ReviewState | null;
  pendingImpacts: number;
  subject: Node;
  /** What it rests on now: the subject, or the revision that repaired it. */
  basis: Node;
}

/** For a revision aliased `r`. */
const nodeOf = (tx: Tx) => tx`jsonb_build_object(
  'ref', r.document -> 'ref', 'kind', r.kind, 'projectId', r.project_id,
  'title', r.document #> '{content,title}', 'visibility', r.visibility,
  'outcome', r.document #> '{content,details,outcome}',
  'recordedAt', extract(epoch from r.recorded_at),
  'citation', concat(r.document #>> '{content,title}', ' — ', (
      select string_agg(c ->> 'displayName', ', ')
      from jsonb_array_elements(r.document -> 'contributors') c
    ), ', ', left(r.document ->> 'createdAt', 10), ', revision ', r.id),
  'isCurrent', exists (select from records k where k.origin_id = r.origin_id
    and k.id = r.record_id and k.current_revision_id = r.id))`;

const cite = ({ ref, kind, title, citation, isCurrent }: Node) => ({
  ref,
  kind,
  title,
  citation,
  isCurrent,
});

/** Links at `seeds` whose other end the viewer may read, oldest first. */
async function loadEdges(
  tx: Tx,
  canRead: CanRead,
  seeds: RevisionRef[],
  direction: "outgoing" | "both",
): Promise<Edge[]> {
  const pairs = pairsOf(tx, seeds);
  const rows = await tx<Edge[]>`
    select e.relation, e.outgoing, s.document -> 'ref' as seed,
      ${nodeOf(tx)} as node
    from (
      select relation, true as outgoing, from_origin_id as seed_origin,
        from_revision_id as seed_id, to_origin_id as origin_id,
        to_revision_id as id
      from revision_links where (from_origin_id, from_revision_id) in ${pairs}
      ${
        direction === "both"
          ? tx`union all
              select relation, false, to_origin_id, to_revision_id,
                from_origin_id, from_revision_id
              from revision_links
              where (to_origin_id, to_revision_id) in ${pairs}`
          : tx``
      }
    ) e
    join record_revisions s on s.origin_id = e.seed_origin and s.id = e.seed_id
    join record_revisions r on r.origin_id = e.origin_id and r.id = e.id
    order by r.recorded_at, r.id, e.relation, e.seed_id`;
  const edges: Edge[] = [];
  for (const edge of rows) {
    const { projectId, visibility } = edge.node;
    if (await canRead(projectId, visibility)) edges.push(edge);
  }
  return edges;
}

/** Conclusions that name the question, or rest on a result linked to it. */
async function loadConclusions(
  tx: Tx,
  canRead: CanRead,
  questions: RevisionRef[],
  results: Node[],
): Promise<Conclusion[]> {
  const refs = results.map(({ ref }) => ref);
  const node = (origin: string, id: string) => tx`(
    select ${nodeOf(tx)} from record_revisions r
    where r.origin_id = ${tx(origin)} and r.id = ${tx(id)})`;
  const rows = await tx<Conclusion[]>`
    select c.id as "conclusionId", c.state, q.state as "reviewState",
      (select count(*)::int from correction_impacts i
        where i.affected_conclusion_id = c.id and i.status = 'pending'
      ) as "pendingImpacts",
      ${node("c.subject_revision_origin_id", "c.subject_revision_id")}
        as subject,
      ${node("b.origin_id", "b.id")} as basis
    from conclusions c
    cross join lateral (
      select * from ${basesOf(tx)} s order by s.since desc limit 1) b
    left join reviews q on q.id = c.accepted_review_id
    where (c.question_revision_origin_id, c.question_revision_id)
        in ${pairsOf(tx, questions)}
      or (c.subject_revision_origin_id, c.subject_revision_id)
        in ${pairsOf(tx, refs)}
      or (b.origin_id, b.id) in ${pairsOf(tx, refs)}
    order by c.created_at, c.id`;
  const conclusions: Conclusion[] = [];
  for (const row of rows) {
    const { subject, basis } = row;
    if (!(await canRead(subject.projectId, subject.visibility))) continue;
    if (!(await canRead(basis.projectId, basis.visibility))) continue;
    conclusions.push(row);
  }
  return conclusions;
}

/** The revisions, among these, on which a review decision stands. */
async function loadReviewedKeys(
  tx: Tx,
  nodes: Node[],
): Promise<ReadonlySet<string>> {
  const rows = await tx<{ originId: Id; revisionId: Id }[]>`
    select distinct subject_revision_origin_id as "originId",
      subject_revision_id as "revisionId"
    from reviews
    where state in ('approved', 'changes-requested', 'rejected')
      and (subject_revision_origin_id, subject_revision_id)
        in ${pairsOf(
          tx,
          nodes.map(({ ref }) => ref),
        )}`;
  return new Set(rows.map(revisionKey));
}

/** The newest listed revision of each record. */
const latestPerRecord = (nodes: Node[]) => [
  ...new Map(
    nodes
      .toSorted((a, b) => a.recordedAt - b.recordedAt)
      .map((node) => [`${node.ref.originId}/${node.ref.recordId}`, node]),
  ).values(),
];

/** Everything the answers rest on, through readable revisions only. */
async function loadFoundations(
  tx: Tx,
  canRead: CanRead,
  answers: RevisionRef[],
): Promise<Edge[]> {
  const visited = new Set(answers.map(revisionKey));
  const found: Edge[] = [];
  let frontier = answers;
  while (frontier.length > 0) {
    const edges = (await loadEdges(tx, canRead, frontier, "outgoing")).filter(
      ({ relation }) => relation === "depends_on" || relation === "reproduces",
    );
    found.push(...edges);
    frontier = [];
    for (const { node } of edges) {
      const key = revisionKey(node.ref);
      if (visited.has(key)) continue;
      visited.add(key);
      frontier.push(node.ref);
    }
  }
  return found;
}

/** Revisions reachable from `start` along these links. */
function reachable(start: RevisionRef, edges: Edge[]): Set<string> {
  const next = Map.groupBy(edges, ({ seed }) => revisionKey(seed));
  const seen = new Set([revisionKey(start)]);
  // A Set visits entries added while it is being read.
  for (const key of seen) {
    for (const { node } of next.get(key) ?? []) seen.add(revisionKey(node.ref));
  }
  return seen;
}

const summarySchema = z.strictObject({
  viewerActorId: idSchema.nullable(),
  questionRecordId: idSchema,
  /** Defaults to this installation. */
  originId: idSchema.optional(),
});

/**
 * Where a question stands, with each statement tied to an exact revision. Built
 * from live rows on every call. Null when the question is missing or not
 * readable; anything else the viewer may not read is left out without a trace.
 */
export async function buildQuestionSummary(
  sql: postgres.Sql,
  input: z.input<typeof summarySchema>,
): Promise<QuestionSummary | null> {
  const { viewerActorId, questionRecordId, originId } = parseRequest(
    summarySchema,
    input,
  );
  return transact(sql, async (tx) => {
    const canRead = readerFor(tx, viewerActorId);
    const revisions = await tx<{ node: Node; body: string }[]>`
      select ${nodeOf(tx)} as node, r.document #>> '{content,body}' as body
      from record_revisions r
      where r.origin_id = ${originId ?? tx`(select id from installation)`}
        and r.record_id = ${questionRecordId} and r.kind = 'question'`;
    const current = revisions.find(({ node }) => node.isCurrent);
    if (!current) return null;
    const { projectId, visibility } = current.node;
    if (!(await canRead(projectId, visibility))) return null;
    const questionRefs: RevisionRef[] = [];
    for (const { node } of revisions) {
      if (await canRead(projectId, node.visibility)) {
        questionRefs.push(node.ref);
      }
    }

    const questionEdges = await loadEdges(tx, canRead, questionRefs, "both");
    const linkedResults = questionEdges
      .filter(
        ({ node, outgoing, relation }) =>
          node.kind === "result" && !outgoing && relation !== "inspired_by",
      )
      .map(({ node }) => node);
    const everyConclusion = await loadConclusions(
      tx,
      canRead,
      questionRefs,
      linkedResults,
    );
    const refsOf = (some: Conclusion[]) =>
      some.flatMap(({ subject, basis }) => [subject.ref, basis.ref]);
    const conclusions = everyConclusion.filter(
      ({ state }) => state !== "withdrawn" && state !== "superseded",
    );
    const concluded = refsOf(conclusions);
    // A withdrawn answer must not come back as a bare result.
    const concludedKeys = new Set(refsOf(everyConclusion).map(revisionKey));
    const openResults = linkedResults.filter(
      ({ ref }) => !concludedKeys.has(revisionKey(ref)),
    );
    const answerEdges = await loadEdges(
      tx,
      canRead,
      [...concluded, ...openResults.map(({ ref }) => ref)],
      "both",
    );
    const rivals = answerEdges
      .filter(
        ({ node, relation }) =>
          node.kind === "result" && relation === "contradicts",
      )
      .map(({ node }) => node);
    const results = latestPerRecord([...openResults, ...rivals]).filter(
      ({ ref }) => !concludedKeys.has(revisionKey(ref)),
    );
    const reviewed = await loadReviewedKeys(tx, results);

    const answerRefs = [...concluded, ...results.map(({ ref }) => ref)];
    const answerKeys = new Set(answerRefs.map(revisionKey));
    const disputes = (
      await loadEdges(tx, canRead, [...answerRefs, ...questionRefs], "both")
    ).filter(({ relation }) => relation === "contradicts");
    const contradictedBy = ({ ref }: Node) =>
      disputes
        .filter(
          ({ outgoing, seed, node }) =>
            outgoing &&
            revisionKey(seed) === revisionKey(ref) &&
            answerKeys.has(revisionKey(node.ref)),
        )
        .map(({ node }) => node.ref);

    const competingAnswers: CompetingAnswer[] = [
      ...conclusions.map(({ conclusionId, state, reviewState, basis }) => ({
        ...cite(basis),
        conclusionId,
        state,
        pendingRecheck: state === "pending-recheck",
        unreviewed: !(
          state === "rejected" ||
          (state === "accepted" && reviewState === "approved")
        ),
        contradicts: contradictedBy(basis),
      })),
      ...results.map((node) => ({
        ...cite(node),
        conclusionId: null,
        state: null,
        pendingRecheck: false,
        unreviewed: !reviewed.has(revisionKey(node.ref)),
        contradicts: contradictedBy(node),
      })),
    ];

    const foundations = await loadFoundations(tx, canRead, answerRefs);
    const backing = [...questionEdges, ...answerEdges].filter(
      ({ relation, outgoing }) =>
        relation === "reproduces" || (relation === "depends_on" && !outgoing),
    );
    const standing = competingAnswers
      .filter(({ state, unreviewed }) => state === "accepted" && !unreviewed)
      .map((answer) => ({
        answer,
        restsOn: reachable(answer.ref, foundations),
      }));
    const evidenceNodes = new Map(
      [...foundations, ...backing]
        .filter(({ node }) => node.kind === "evidence")
        .map(({ node }) => [revisionKey(node.ref), node]),
    );
    const evidence = [...evidenceNodes]
      .map(([key, node]) => {
        const seeds = backing
          .filter((edge) => revisionKey(edge.node.ref) === key)
          .map(({ seed }) => seed);
        const supported = standing
          .filter(
            ({ answer, restsOn }) =>
              restsOn.has(key) ||
              seeds.some((s) => revisionKey(s) === revisionKey(answer.ref)),
          )
          .map(({ answer }) => answer.ref);
        const asked = seeds.filter(
          ({ recordId }) => recordId === questionRecordId,
        );
        const supports = [...supported, ...asked];
        return { ...cite(node), conclusionId: null, supports };
      })
      .filter(({ supports }) => supports.length > 0);
    const evidenceFor = ({ ref }: CitedRevision) =>
      evidence.filter(({ supports }) =>
        supports.some((each) => revisionKey(each) === revisionKey(ref)),
      ).length;
    const strongestSupport: SupportItem[] = [
      ...standing
        .map(({ answer }) => answer)
        .sort((a, b) => evidenceFor(b) - evidenceFor(a))
        .map(({ ref, kind, title, citation, isCurrent, conclusionId }) => ({
          ...{ ref, kind, title, citation, isCurrent, conclusionId },
          supports: questionRefs.filter(
            ({ revisionId }) => revisionId === current.node.ref.revisionId,
          ),
        })),
      ...evidence.sort((a, b) => b.supports.length - a.supports.length),
    ];

    type Dissent = Extract<Objection, { type: "dissent" }>;
    const dissents = await tx<Dissent[]>`
      select 'dissent' as type, d.id as "dissentId", d.review_id as "reviewId",
        r.document -> 'ref' as against, d.created_at as "createdAt"
      from review_dissents d join record_revisions r
        on r.origin_id = d.subject_revision_origin_id
        and r.id = d.subject_revision_id
      where d.status = 'open' and (r.origin_id, r.id) in ${pairsOf(
        tx,
        answerRefs,
      )}
      order by d.created_at, d.id`;
    const contradictions = disputes
      .filter(({ outgoing }) => !outgoing)
      .map(({ node, seed }) => ({
        type: "contradiction" as const,
        ...cite(node),
        against: seed,
      }));

    const related = latestPerRecord(
      [...questionEdges, ...answerEdges, ...foundations].map(
        ({ node }) => node,
      ),
    );
    return {
      question: { ...cite(current.node), body: current.body },
      competingAnswers,
      strongestSupport,
      unresolvedObjections: [...dissents, ...contradictions],
      failedAttempts: related
        .filter(
          ({ kind, outcome }) => kind === "attempt" && outcome === "failed",
        )
        .map(cite),
      openGaps: related.filter(({ kind }) => kind === "gap").map(cite),
      pendingCorrectionCount: conclusions.reduce(
        (total, { pendingImpacts }) => total + pendingImpacts,
        0,
      ),
    };
  });
}
