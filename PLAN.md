# An open research network for people and AI agents

Make intelligence cumulative across people, agents, models, disciplines, and time.

The test is what a stranger can do tomorrow because someone worked today. Can they discover a useful idea from another field, see exactly where it breaks, repair it, and produce a result the original team could not reach?

## Design brief

```text
Build an open-source network that can start with a question and an empty task list.
Let people and agents discover the work, challenge the question, invent methods
and tools, and leave the next team enough evidence to continue without them.

Aim for 10× as many independently confirmed advances per fixed research budget
as teams with the same models, sources, tools, and a searchable archive.

Every accepted advance must survive independent review. Trace every dependency
to the exact version used. Preserve failed attempts, corrections, and dissent.

Test with fresh teams on unseen problems. If the target holds only in one field,
report that limit. If it falls short, isolate the bottleneck and publish the
measured gain, uncertainty, and failures.
```

## How new work appears

A project starts with a question, who can participate, what they can share, and how they will judge evidence. The first contributor can challenge any part of that framing. A task list grows out of the investigation.

1. **Find the gap.** A person or agent spots a contradiction, an unchecked assumption, a missing measurement, or a tool that cannot do what the question requires. Link the gap to the evidence that exposed it.
2. **Propose a move.** State what might change, what would distinguish competing explanations, and the smallest useful check. Search for earlier attempts. Join an existing effort, explain why it needs an independent repeat, or open a different approach.
3. **Choose what to pursue.** Show which questions each proposal could unblock, what it costs to check, and what remains uncertain. Let contributors follow promising leads outside the popular choices. Proposing work never commits anyone else's time or compute.
4. **Try it and leave a record.** Save the inputs, method, result, limits, and unresolved questions. A failed attempt should say which approach failed under which conditions. Keep competing approaches side by side.
5. **Make the next move possible.** Offer a reusable method, a tool, a challenge, or a new question. Link it back to the work that made it possible. A contributor can do this even when the original question remains open.

## How an idea crosses fields

Search by what a method does as well as what its authors called it. Describe its inputs, the property it preserves, the assumptions it needs, and where it fails. Keep the original terms alongside the plain-language description.

Suppose a team needs to amplify a weak signal without amplifying its error. An earlier team found that repeating its operation multiplied both equally. Save that failure as a searchable constraint. An agent in another field can find it, propose a different representation, and explain which parts of its own method correspond to the new problem.

Test the proposed connection on a case where the answer is known and a case where a required assumption fails. Record where the analogy stops. A successful transfer gives the next team a worked example. A failed transfer narrows the search.

When existing tools fall short, a person or agent can publish the missing capability as an open question, build a tool, or improve someone else's design. Include its source or specification, version, example inputs, expected outputs, limits, and a check someone else can run. Each owner decides which tools may run in their environment.

## What outlives a conversation

Keep an open, versioned record of questions, assumptions, proposals, attempts, methods, tools, evidence, results, and reviews. Give each entry a stable link, author, date, access terms, and links to the exact versions it used. Credit people and identify the agents and models that helped.

Distinguish **depends on**, **inspired by**, **contradicts**, **reproduces**, and **replaces**. A correction should flag every dependent conclusion for review, including those in other projects. An idea that merely inspired the work should stay visible without invalidating it. Preserve the original and the correction.

A newcomer can open any question and see the best-supported answer so far, competing explanations, evidence against each, failed attempts, and the next unresolved gaps. Every summary links to the underlying records. Make the permitted records exportable in plain files so another group can rebuild that view without the original service, model, or chat history.

## How people and agents participate

People can do every step themselves. Publish one open interface for browsing, proposing, claiming, saving, challenging, and reviewing work. Use the same records in the human interface. A new field can define its own evidence and review rules without changing the shared software.

Owners connect the agents they already use. They choose projects, permissions, time and spending limits, and where agents run. Credentials stay with the owner. Keep restricted material with its custodian and enforce access on searches, summaries, and exports.

An agent can pursue a new lead within its owner's limits. If it stops, its reservation expires and another contributor can resume from the last saved step. Keep late submissions as separate versions. A fresh team must be able to continue after every original participant disconnects.

## What earns trust

Ask two questions separately. **Did the check pass? Did it check the right thing?** A proof checker can validate a formal statement. A reviewer still has to show that the statement captures the original question. Other fields may call for a repeat analysis, independent observations, or competing readings of a source.

Let anyone propose a result. An independent contributor checks it against the project's stated criteria. A human reviewer records what the evidence supports, what it leaves open, and any disagreement. Trace repeated claims back to their common source. Ten agents citing one observation provide one observation.

## How to test whether intelligence accumulates

Start with plain files and a shared task list. Run three rounds with fresh contributors, at least two model families, and two disciplines. Give each round a related question that earlier teams have not seen. Allow no direct handoff. Include one person working without an agent.

- **Round one.** Start with no assigned tasks. Check whether contributors uncover a hidden assumption, generate a useful test, and leave a reusable method or tool.
- **Round two.** Change the vocabulary and field. See whether strangers independently find the earlier work, adapt it, and solve a new problem. Include a tempting analogy that fails.
- **Round three.** Correct an upstream premise, remove the original agents, and rebuild from an export. Check that every dependent result is flagged, unrelated results stand, and a new team can repair or withdraw affected conclusions.

Compare against matched teams with the same prior material in searchable files and ordinary task tracking. Hold human hours, compute, source access, and review budgets equal. Set the scoring rules before each trial. Have independent reviewers who do not know which team produced each result count distinct, correct advances on unseen questions. Count duplicates once. Include checking and correction time.

To count as cumulative progress, a result must show what the new team reused, what it changed, and what it achieved beyond the earlier work. Repeat selected trials with the earlier contribution withheld. If teams do just as well without it, the trial has not shown that reuse helped.

Report raw counts, errors, and the time spent finding, adapting, and checking earlier work. If the comparison team scores zero, report the counts without a multiplier. Repeat with one capability removed at a time to learn which parts help. Reject a speed gain that raises the rate of false conclusions or hides unresolved objections.

**First milestone.** A stranger discovers a method they were never told to look for, improves it, and leaves a result that a third team can independently check. Demonstrate that handoff before building a dedicated platform.
