/**
 * 13.07: a working agent over plain HTTP.
 *
 * The script imports nothing but the typed client, so it can run on a laptop
 * that has no database, no repository, and no server code. Point it at a
 * running Furtherwork with three variables:
 *
 *   FURTHERWORK_URL=https://furtherwork.example
 *   FURTHERWORK_TOKEN=<agent bearer token>
 *   FURTHERWORK_PROJECT_ID=<project UUID>
 *
 * `FURTHERWORK_AGENT_MODEL` and `FURTHERWORK_QUERY` are optional. Run it with
 * `bun examples/agents/http-cli.ts`.
 *
 * The workflow is exported as `runHttpAgentWorkflow` so a test can drive it
 * end to end against any furtherwork server, live or fake.
 */

import {
  FurtherworkClient,
  FurtherworkClientError,
  type FurtherworkClientOptions,
  type RevisionWriteResult,
  type TaskClaim,
  type WriteResult,
} from "@furtherwork/client";
import type { Id, RevisionRef } from "@furtherwork/contracts";

export interface HttpAgentWorkflowOptions {
  projectId: Id;
  /** Work on this question or gap instead of discovering one. */
  questionRef?: RevisionRef;
  /** Search text used when `questionRef` is absent. */
  query?: string;
  signal?: AbortSignal;
}

export interface HttpAgentWorkflowResult {
  /** The question or gap the proposal answers. */
  questionRef: RevisionRef;
  proposalRef: RevisionRef;
  taskId: Id;
  /** The checkpoint the second claim resumed from. */
  checkpointRef: RevisionRef;
  firstGeneration: number;
  /** A release then claim must resume at generation 2. */
  resumedGeneration: number;
  submissionRef: RevisionRef;
}

const OPEN_TERMS = {
  visibility: "public",
  reuseTerms: { type: "no_reuse_granted" },
  provenance: { sources: [] },
} as const;

const CHECKPOINT_NOTE = {
  inputs: "The question revision, plus the proposal written in this run.",
  method:
    "Claim the task, draft an attempt from the question, and checkpoint it.",
  output: "A drafted attempt saved as a checkpoint revision.",
  uncertainty: "The draft has not been checked by another contributor.",
  failedConditions: "None observed while drafting.",
  nextOpenQuestion: "Does the draft answer the question as written?",
} as const;

function refOf(result: RevisionWriteResult | WriteResult, what: string) {
  const ref = result.revision?.ref;
  if (!ref) throw new Error(`${what} returned no revision ref`);
  return ref;
}

/** The first visible question or gap, found by search, then by listing. */
async function findQuestion(
  client: FurtherworkClient,
  { projectId, questionRef, query, signal }: HttpAgentWorkflowOptions,
): Promise<RevisionRef> {
  if (questionRef) {
    // Reading it proves this token may see the work it is about to touch.
    await client.getRecord(questionRef.recordId, { signal });
    return questionRef;
  }
  const text = query ?? "what question is this project trying to answer";
  const found = await client.search(
    { q: text, projectId, limit: 10 },
    { signal },
  );
  const hit = found.items.find(
    ({ kind }) => kind === "question" || kind === "gap",
  );
  if (hit) return hit.ref;
  const listed = await client.listRecords(
    projectId,
    { kind: "question", limit: 1 },
    { signal },
  );
  const [first] = listed.records;
  if (!first) {
    throw new Error(
      `No visible question or gap in project ${projectId}; nothing to work on`,
    );
  }
  return first.ref;
}

/** A claimable task, else a freshly created one. */
async function claimRunnableTask(
  client: FurtherworkClient,
  projectId: Id,
  base: RevisionRef,
  proposalRef: RevisionRef,
  title: string,
  signal: AbortSignal | undefined,
): Promise<{ taskId: Id; claim: TaskClaim }> {
  const queue = await client.listTasks(
    projectId,
    { availability: "claimable", limit: 20 },
    { signal },
  );
  for (const candidate of queue.tasks) {
    try {
      const claim = await client.claimTask(
        candidate.taskId,
        { leaseSeconds: 900 },
        { signal },
      );
      return { taskId: candidate.taskId, claim };
    } catch (error) {
      // Someone else holds it, or its claim lapsed: try the next one.
      if (!(error instanceof FurtherworkClientError)) throw error;
      if (error.status !== 409 && error.status !== 404) throw error;
    }
  }
  const created = await client.createTask(
    projectId,
    {
      title,
      baseRevisionRef: base,
      proposalRef,
      estimatedMinutes: 30,
    },
    { signal },
  );
  const claim = await client.claimTask(
    created.taskId,
    { leaseSeconds: 900 },
    { signal },
  );
  return { taskId: created.taskId, claim };
}

/**
 * Compatibility check, discover the question, propose, claim, checkpoint,
 * release, resume at generation 2, then submit the finished attempt.
 */
export async function runHttpAgentWorkflow(
  client: FurtherworkClient,
  options: HttpAgentWorkflowOptions,
): Promise<HttpAgentWorkflowResult> {
  const { projectId, signal } = options;
  await client.checkCompatibility({ signal });

  const questionRef = await findQuestion(client, options);
  const title = `Attempt at ${questionRef.revisionId.slice(0, 8)}`;

  const proposal = await client.createProposal(
    projectId,
    {
      targetRef: questionRef,
      proposalKind: "general",
      title: `Proposal: ${title}`,
      body: "Work the question directly, then record what the attempt showed.",
      test: "The submitted attempt states an outcome and its observations.",
      costEstimate: "One agent session.",
      ...OPEN_TERMS,
    },
    { signal },
  );
  const proposalRef = refOf(proposal, "createProposal");

  const { taskId, claim } = await claimRunnableTask(
    client,
    projectId,
    questionRef,
    proposalRef,
    title,
    signal,
  );

  const content = {
    kind: "question" as const,
    title,
    body: "Drafted from the question, checkpoints recorded before submitting.",
  };

  const checkpoint = await client.checkpointTask(
    taskId,
    {
      reservationId: claim.reservation.reservationId,
      expectedGeneration: claim.reservation.generation,
      content,
      note: CHECKPOINT_NOTE,
      ...OPEN_TERMS,
    },
    { signal },
  );
  const checkpointRef = checkpoint.revisionRef;

  // Hand the claim back, then resume from the checkpoint: generation 2.
  await client.releaseTask(
    taskId,
    {
      reservationId: claim.reservation.reservationId,
      expectedGeneration: claim.reservation.generation,
    },
    { signal },
  );
  const resumed = await client.claimTask(
    taskId,
    { leaseSeconds: 900, resumeIfExpired: true },
    { signal },
  );
  const basedOnRevisionId =
    resumed.reservation.checkpointRevisionId ??
    resumed.reservation.checkpointRef?.revisionId ??
    checkpointRef.revisionId;

  const submitted = await client.submitTask(
    taskId,
    {
      reservationId: resumed.reservation.reservationId,
      expectedGeneration: resumed.reservation.generation,
      basedOnRevisionId,
      content: {
        kind: "question",
        title,
        body: "Submitted after the checkpointed draft.",
      },
      ...OPEN_TERMS,
    },
    { signal },
  );

  return {
    questionRef,
    proposalRef,
    taskId,
    checkpointRef,
    firstGeneration: claim.reservation.generation,
    resumedGeneration: resumed.reservation.generation,
    submissionRef: submitted.revisionRef,
  };
}

function clientFromEnv(): {
  client: FurtherworkClient;
  projectId: Id;
  query: string | undefined;
} {
  const baseUrl = process.env.FURTHERWORK_URL;
  const projectId = process.env.FURTHERWORK_PROJECT_ID;
  if (!baseUrl || !projectId) {
    throw new Error(
      "Set FURTHERWORK_URL and FURTHERWORK_PROJECT_ID (and FURTHERWORK_TOKEN)",
    );
  }
  const options: FurtherworkClientOptions = { baseUrl };
  const token = process.env.FURTHERWORK_TOKEN;
  if (token) options.token = token;
  const model = process.env.FURTHERWORK_AGENT_MODEL;
  if (model) options.agentModel = model;
  return {
    client: new FurtherworkClient(options),
    projectId: projectId as Id,
    query: process.env.FURTHERWORK_QUERY,
  };
}

async function main(): Promise<void> {
  const { client, projectId, query } = clientFromEnv();
  const meta = await client.checkCompatibility();
  console.log(
    `Compatible with ${client.baseUrl} (installation ${meta.installationId})`,
  );
  const result = await runHttpAgentWorkflow(client, {
    projectId,
    ...(query === undefined ? {} : { query }),
  });
  console.log(
    [
      `question   ${result.questionRef.recordId}`,
      `proposal   ${result.proposalRef.recordId}`,
      `task       ${result.taskId}`,
      `checkpoint ${result.checkpointRef.recordId}`,
      `generation ${result.firstGeneration} -> ${result.resumedGeneration}`,
      `submitted  ${result.submissionRef.recordId}`,
    ].join("\n"),
  );
}

if (import.meta.main) {
  await main();
}
