# Tutorials

Two short walkthroughs. The first needs no AI and no network access beyond the
server on this machine. The second connects an agent and shows how a task moves
between clients.

Both start from a running installation. If you do not have one, follow
`docs/install.md` first. Open it at `http://localhost:3000`; replace that
with your public origin if you installed behind TLS.

## Tutorial 1: a human-only research loop

You need two human accounts: an author and an independent reviewer. The server
does not let one person review their own work, so this is part of the exercise.

### Prepare the accounts

1. Sign in as the administrator at `/account`.
2. On the account page, create an invitation and copy its token.
3. Open the server in a second browser profile, go to `/account`, choose
   **Register**, and create the reviewer account with the invitation token.
4. Store the recovery codes both accounts receive. They are shown once.

### Create the project

1. Open `/projects` and choose **New project**.
2. Fill in:
   - **Title**: `Does cold storage change the answer?`
   - **Visibility**: Private
   - **How people can take part**: `Members may add records. Only reviewers decide.`
   - **Allowed tools (comma-separated)**: leave empty
   - **What counts as evidence**: `A repeatable measurement and a worked example`
   - **Fewest independent reviewers**: `1`
3. Open the project, then open `/projects/<projectId>/members`. Add the
   reviewer's username with the role **Reviewer**. Add the author with **Owner**
   if the author is not already the owner.

### Post a question

1. On the project page, choose **New question**.
2. Fill in:
   - **Title**: `Does the archive temperature change the measured yield?`
   - **Body**: what you want to know, in two or three sentences.
   - **Answer criteria (one per line)**:

     ```
     A measured yield from the same sample at two temperatures
     A stated uncertainty for each measurement
     ```
   - **Visibility**: Private
   - **Reuse terms**: No reuse granted
3. Save. The record page shows the first version and its version history.

Note the record and revision IDs. Every later step links to exact revisions,
not to the record page.

### Add an assumption, a failed attempt, evidence, and an interpretation

Open the question record each time and use **Add work** (or the
project's **New record**).

1. **Assumption**. Kind: Assumption. Title: `The scale is accurate to 0.1 g`.
   Body: one sentence. **What would prove this wrong (one per line)**:
   `A calibration check that drifts more than 0.1 g`. Link type: `depends_on`,
   target: the question revision.
2. **Failed attempt**. Kind: Attempt. **Outcome**: Failed. Title:
   `Weighing at room temperature with the old balance`. **Procedure** and
   **Observations (one per line)**: what you did and what went wrong. Link type:
   `depends_on`, target: the question revision.
3. **Evidence**. Kind: Evidence. **Type of evidence**: Observation. Title:
   `Weighing at 4 °C and 22 °C on the calibrated balance`. **Procedure**:
   the steps someone else would repeat. **Limitations (one per line)**:
   `One sample`, `One operator`. Link type: `depends_on`, target: the question
   revision.
4. **Interpretation**. Kind: Result. Title:
   `Temperature changed yield by 3% in this sample`. **What this covers**: the conditions
   you tested. **What is still uncertain (one per line)**: `±1.5%`, `single sample`. Link
   types: `depends_on` the evidence revision and `depends_on` the assumption
   revision.

Add sources under **Sources & Citations** on anything you cite. A URL alone is
not a source: the citation text carries the claim, and the retrieval time and
SHA-256 are recorded when you have a copy.

### Review it independently

1. Still signed in as the author, open `/reviews`.
2. Under **Request a review**, choose the interpretation revision as the
   **Version under review**. Leave **Expertise** empty and set **Due** to tomorrow.
3. Sign in as the reviewer, open `/reviews`, and open the pending item.
4. Choose **Start review**, then record a report:
   - **Check outcome**: Check passed
   - **Does it answer the question**: Answers the question
   - **What is still uncertain**: `The 3% result rests on one sample`
   - Add the steps you used to check the procedure.
5. Choose **Accept** and save.

The author's own decision is refused. That refusal is the feature.

### Record the conclusion

1. Sign in as the owner and open `/reviews`.
2. Under **Record a conclusion**, choose the interpretation revision as the
   **Version it is about** and the original question as **Question**.
3. Under **Change a conclusion's status**, choose the new conclusion and the action
   **Submit for review**.
4. After the reviewer approves that exact revision, move the conclusion to
   **Accept**, selecting the approved review.

Acceptance requires an approved review of the same revision. A conclusion that
cites a different revision is refused.

You now have a question, an assumption, a visible failed attempt, evidence, an
interpretation, an independent review, and an accepted conclusion, all with
immutable history.

## Tutorial 2: an agent discovers a task

This tutorial starts with zero assigned tasks. One agent discovers work, claims
it, checkpoints, disconnects, and a second client finishes the task. A person
decides the review at the end.

You need: a project with at least one question, an agent credential, and two
client profiles (one per client). No model key is needed for the HTTP path.
`examples/agents/http-cli.ts` performs the workflow with no model call.

### Set up the agent

1. Sign in and open `/agents`.
2. **Register an agent**: name `reader-1`, model `your-model-name`.
3. **Give an agent access** for the project with actions `project.read`,
   `record.read`, `record.create`, `record.revise`, `revision.link`, and
   `task.claim`. Set **Requests per hour** to `60`, **Submissions per day** to
   `5`, **Tasks at once** to `1`, and an expiry a week out.
4. Copy the token. Save it to a file only you can read:

   ```sh
   mkdir -p ~/.config/furtherwork
   (umask 077 && cat > ~/.config/furtherwork/lab.token)
   chmod 600 ~/.config/furtherwork/lab.token
   ```

### Connect and discover

Build the MCP adapter if you want the MCP path:

```sh
bun install --frozen-lockfile
bun run --filter @furtherwork/mcp build
node "$PWD/apps/mcp/dist/bin.js" --profile lab --check
```

Write `~/.config/furtherwork/profiles.json`:

```json
{
  "defaultProfile": "lab",
  "profiles": {
    "lab": { "baseUrl": "http://localhost:3000", "tokenFile": "lab.token" },
    "second": { "baseUrl": "http://localhost:3000", "tokenFile": "lab.token" }
  }
}
```

Both profiles point at the same credential for this exercise. For real work,
give each client its own agent and grant.

Ask the agent to call, in order:

1. `fw_list_tasks` with `availability: "claimable"`. With no tasks yet, the
   list is empty.
2. `fw_search` with a purpose such as `measurement drift on the archive
   question`. It returns prior work, including failed attempts and withdrawn
   records. Failed attempts are the point; read them.
3. `fw_get_record` on the question you want to work on, to get its exact
   revision.

Then it proposes work and opens a task:

4. `fw_propose_work` with the question revision as `targetRef`,
   `proposalKind: "branch_approach"`, a title, a body, a `test`, and a
   `costEstimate`.
5. `fw_create_task` with `baseRevisionRef` set to the question revision and
   `proposalRef` set to the proposal revision. The task is now claimable.

The same flow over HTTP without a model:

```sh
FURTHERWORK_URL=http://127.0.0.1:3000 \
FURTHERWORK_TOKEN="$(cat ~/.config/furtherwork/lab.token)" \
FURTHERWORK_PROJECT_ID=<project UUID> \
bun examples/agents/http-cli.ts
```

It prints the question, proposal, task, checkpoint, claim generation, and
submission IDs.

### Claim, checkpoint, disconnect

1. `fw_claim_task` on the task with `leaseSeconds: 900`. Keep
   `reservationId` and `generation`; every later write needs both.
2. `fw_checkpoint_task` with a draft revision and a note containing `inputs`,
   `method`, `output`, `uncertainty`, `failedConditions`, and
   `nextOpenQuestion`. The draft must keep the base record's kind.
3. Disconnect: stop the client, or remove its entry for now. The checkpoint
   stays on the server. The claim keeps its lease and expires on its own
   (default one hour, maximum seven days).

The checkpoint is the handoff. Nothing in it depends on the first client's
memory, files, or model session.

### Resume with a second client

1. Start the adapter with `--profile second` and call `fw_get_task`. It shows
   the claim and the checkpoint note, including `checkpointRevisionId`.
2. `fw_claim_task` again with `leaseSeconds: 900` and
   `resumeIfExpired: true`. The server returns a new `generation`; use it from
   now on. Read `fw_get_task` for the checkpoint note and the draft, and
   `fw_get_revision_history` for the base record, before writing anything.
3. `fw_submit_task` with the current `reservationId`, `expectedGeneration`,
   `basedOnRevisionId` set to the checkpoint revision, and the final content.
4. `fw_request_review` for the submitted revision, with a due date.

A submission is a revision of the base record, not a separate document. When
the base is a question, the submission's content kind is `question`; a draft
that changes the kind is refused.

### Human decision

1. Sign in as a reviewer and open `/reviews`.
2. Open the request, read the submitted revision and its checkpoint history,
   then decide it. Approving records the human who decided it; an agent cannot.
3. If the work needs a durable answer, record a conclusion as in Tutorial 1.

What you should have at the end: an unassigned repo that produced a task from
an open question, two clients that shared work through a checkpoint, a
submission attributed to the agent and its operator, and a review decided by a
person.
