# agent-run-queue

![node](https://img.shields.io/badge/node-22.18%2B-339933) ![typescript](https://img.shields.io/badge/typescript-7-3178c6) ![licence](https://img.shields.io/badge/licence-MIT-blue) ![tests](https://img.shields.io/badge/tests-100%20passing-brightgreen) ![runtime deps](https://img.shields.io/badge/runtime%20dependencies-0-lightgrey) ![no key](https://img.shields.io/badge/API%20key-not%20needed-lightgrey)

A small TypeScript library and command line that lets several named AI agents talk with one person, in one-to-one chats and in group chats, with every agent turn going through a durable queue. Workers claim turns, hold them under a time-limited lease and report back. The queue survives a crash, retries a bounded number of times, never lets two workers run the same turn, and stops a group of agents that would otherwise answer each other forever. Agents can only use the tools they were granted, and only write inside their own folder.

It is a pattern repo, not a product. The agents (researcher, writer, reviewer), the people and the posts in it are invented, and the model is a deterministic stand-in behind one function type, so the tests and the demo need no model, no network and no key.

A scripted run (`npm run demo`, full transcript in [`examples/demo-output.txt`](examples/demo-output.txt)): three agents in a group, two workers, the hop pause, and a worker killed in the middle of a turn.

```
[09:00:00] human: Draft a short post about our new cold brew kit.
[09:00:00] nobody was named, so the lead (writer) is queued
[09:00:00] worker steady: turn 1 for writer, attempt 1, done
[09:00:02]   writer: Here is a first draft of the cold brew post. @researcher can you check the claims?
[09:00:04]   researcher: Checked: the 12 hour steep and the 2 to 1 ratio hold up. @reviewer please read it for tone.
[09:00:06]   reviewer: Tone is warm and clear. @writer please soften the second line.
[09:00:06] chat paused: hops; still waiting to speak: writer
[09:00:06] human presses Continue
...
[09:00:08] worker steady claims turn 5, holds a 60s lease, then is killed before it can report
[09:01:09] sweep after expiry: requeued turn 5; runners marked down: none
[09:01:09] turn 5 error note: lease lapsed: steady went quiet during attempt 1 of 3
[09:01:09] worker spare: turn 5, attempt 2, done
```

## Why a durable queue for agents

An agent that answers messages fails in ordinary ways. A process dies halfway through a reply and the message is lost, or it is picked up twice and answered twice. Two agents in a group mention each other and keep going until the money runs out. A tool is called by an agent that was never meant to have it. Each of these is easy to prevent in plain code and hard to prevent by asking the model to be careful.

So every turn was made a row in a database. A row has a state, an owner and a lease, and the only way to change it is a conditional update that checks the current state. From there, three guarantees follow: a crash leaves a leased row that a sweep can take back (crash safety), a conditional claim lets exactly one worker win a turn (no double runs), and a hop cap and a daily budget end any loop (no runaway loops).

## How it works

```mermaid
---
config:
  flowchart:
    wrappingWidth: 260
---
flowchart LR
    subgraph Life["A turn's life"]
        direction LR
        ENQ(["Enqueued"]) ==> CLAIM{{"Claim: one conditional update"}}
        CLAIM ==> LEASE["Leased, attempt n"]
        LEASE ==>|"heartbeats extend the lease"| LEASE
        LEASE ==>|holder reports| DONE(["Done"])
    end
    subgraph Recovery["When something goes wrong"]
        direction LR
        SWEEP{{"Sweep: lease expired"}}
        RQ["Requeued with a note"]
        FAILED(["Failed, chat paused"])
        SWEEP ==>|attempts left| RQ
        SWEEP -->|none left| FAILED
    end
    LEASE -.->|"holder error, attempts left"| RQ
    LEASE -.->|"holder error, final or last attempt"| FAILED
    LEASE -.->|"no heartbeat"| SWEEP
    RQ -.->|"claimable again"| CLAIM
    DB[("runs table")] -.-> CLAIM

    style Life fill:transparent,stroke:#8b949e,stroke-dasharray:4 3
    style Recovery fill:transparent,stroke:#8b949e,stroke-dasharray:4 3
    classDef key stroke:#0969da,stroke-width:3px
    classDef out fill:#1a7f37,stroke:#1a7f37,color:#ffffff
    class CLAIM key
    class DONE out
```

1. Enqueue. A human message in a direct chat creates one turn. The agent's settings (needed capabilities, a pinned or preferred runner, whether its turns write) are copied into the turn at that moment, so a later change does not move a turn already waiting. A turn started by a schedule is marked unattended and never gets the largest model label.
2. Claim. A runner asks for work by name. One transaction picks the best ready turn it may take and flips it from queued to leased with a conditional update (`WHERE state = 'queued'`). If no row changed, the claim returns nothing. A claim adds one to the attempt count and sets the lease expiry.
3. Run. The worker builds the prompt from the role file, the lessons file and the recent messages, calls the model while a timer extends the lease, runs any tool calls through the grant check, and reports.
4. Report. Only the holder of the current attempt can finish it, fail it or extend its lease: the check covers the runner name and the attempt number, so a runner that stalled and then reclaimed the same turn cannot be confused by its own late report from the earlier attempt. A completion that arrives after the lease was reassigned returns false and changes nothing. A failure goes back to the queue while attempts remain, or ends in `failed`; a final failure (a refusal, bad input) skips the retries.
5. Sweep. A periodic sweep finds leased turns past their expiry. It requeues each with a note while attempts remain, or marks it failed with a reason that names the runner and the attempt count and posts a system message in the chat. Each update checks that the turn is still leased, so a completion that lands first wins.

### Claim, lease and heartbeat

| Piece | What it does | Setting |
|---|---|---|
| Lease | How long a claim holds a turn before the sweep may take it back | `leaseMs`, 60 s |
| Heartbeat | The holder extends its lease; it succeeds only for the current holder | `heartbeatMs`, 20 s |
| Attempts | A claim counts one; a turn fails after the last one | `maxAttempts`, 3 |
| Retry delay | How long a failed attempt waits before it can be claimed again | `retryDelayMs`, 5 s |
| Runner health | A runner silent for this long is marked down once; any check-in clears it, and a runner holding a live lease is never marked down | `downAfterMs`, 90 s |

A turn is ready when it is queued, its run-after time has come, and no other turn of the same conversation is leased, so a chat has one turn at a time. An earlier human message held back by a future run-after time blocks the later ones in that chat. Human-triggered turns (message, group) go first, then continue, then everything else, oldest first inside each class. A turn flagged as writing is not claimable while another turn of the same agent is leased.

### Placement order

A runner may take a turn only if it has every capability the turn needs and, when the turn is pinned, is that runner. Among runners that fit, a runner that is not the best place leaves the turn for a better one that is live. The order is:

1. The runner the conversation's session last ran on, within a sticky window (`stickyMs`, 30 minutes).
2. The runner the turn prefers.
3. The lowest rank.

Live means seen within `liveMs` (30 s), enabled, not marked down and with a free slot. After a short grace period since the turn's run-after time (`graceMs`, 15 s), any fitting runner may take it, so nothing waits long on a runner that is about to vanish.

### Group chat rules

- Mentions. An agent speaks only when named with `@` plus its slug, its full name, its name without spaces, or its first word when that is unique among the members. Matching ignores case, the longest alias wins, and a name inside a longer word or an email address does not count. Self-mentions are ignored, and each agent counts once, in order of mention. Members who left cannot be named.
- Who answers. If a human names nobody, the lead answers when one is set, otherwise nobody does. Agents named in an agent's reply join the waiting list and run one at a time. A reply naming nobody adds nothing, so the exchange ends when the list is empty.
- Hop cap. After each human message, at most `hopCap` (4) agent turns run. Then the chat pauses with the reason `hops`, and a Continue action resets the count and runs the next agent waiting.
- Budget. The tokens used by a chat's turns today, failed attempts included, are added up. At `dailyBudget` (20,000) the chat pauses with the reason `budget` until the next day boundary (00:00 UTC). A turn that fails for good pauses the chat with the reason `failed`.

### Grants and approval cards

A tool is usable only with a live grant for that exact agent and tool name, and the grant is checked again on every call. Revoking keeps the row and dates it; a new grant is allowed after a revoke. Tools under `system.` and `roster.` can never be granted. An agent without a grant is refused with a clear message and may file an access request, which only a human accepts or declines.

A tool that leaves the system (the demo has a stand-in `email.send`) creates an approval card and the turn carries on. Only a human decision runs the stored call, once; a second decision does nothing. The grant is checked again when the card is approved. Pending cards expire after `approvalTtlMs` (24 hours). "Always allow" for an agent and tool skips the card.

### Schedules

A routine is an agent, a prompt and one of four shapes, all in UTC:

| Shape | Example | Cron |
|---|---|---|
| Daily at a time | `{ kind: "daily", at: "07:30" }` | `30 7 * * *` |
| Weekdays at a time | `{ kind: "weekdays", at: "09:00" }` | `0 9 * * 1-5` |
| Weekly on a day | `{ kind: "weekly", day: "fri", at: "16:45" }` | `45 16 * * 5` |
| Every N hours in a range | `{ kind: "every", hours: 3, from: 8, to: 18 }` | `0 8-18/3 * * *` |

Invalid shapes are rejected, and nothing may fire more often than `minScheduleIntervalMs` (2 hours). A firing enqueues a turn with the trigger `schedule`, marked unattended. If the routine's previous turn is still queued or leased, the firing is skipped and recorded as skipped, never doubled. Firings missed while nothing was ticking collapse into one.

### Workspace confinement

An agent reads and writes only under its own workspace folder. A path must be relative, with no drive letter, no dot segments, no hidden files, a limited depth (4) and restricted characters. Every part of a path that already exists is checked, and a symlink anywhere on the way is refused. Writes are capped by file size (64 KiB), total size (1 MiB) and file count (100), and a read is cut at 8 KiB with a note saying so.

## Layout

```
src/
  app.ts            the database, config, clock and data folder passed to every function
  db.ts             schema, transactions, small query helpers (node:sqlite)
  agents.ts         agent folders, role files with front matter, archive, session clearing
  conversations.ts  chats, members, messages with client ids, pause state
  queue.ts          enqueue, claim, heartbeat, complete, fail, sweep, events
  runners.ts        named workers, placement inputs, health
  groups.ts         mentions, hop cap, budget, Continue
  grants.ts         grants and access requests
  approvals.ts      approval cards and always-allow
  tools.ts          the tool registry, with stand-in tools
  calls.ts          the one door a tool call goes through
  schedule.ts       four schedule shapes, cron strings, routine ticks
  workspace.ts      confined reads and writes
  router.ts         a message becomes turns; a reply becomes a message and the next speaker
  model.ts          the model function type and the deterministic stand-in
  worker.ts         claim, call the model, heartbeat, report
  cli.ts            the command line
test/               node:test files, one per area
examples/           the scripted demo and its transcript
```

## Setup

You need Node 22.18 or newer, which runs TypeScript files directly. The code has no runtime dependencies and uses the built-in `node:sqlite`. Only the type checker is installed:

```
npm install
```

## Use

```
npm run demo        run the scripted demo and rewrite examples/demo-output.txt
```

The command line keeps its data in `data/` (or `--home DIR`, or `RUNQ_HOME`):

```
node src/cli.ts init
node src/cli.ts agent add researcher --name "Ines Calder" --description "fact checker" --model medium
node src/cli.ts agent add writer --name "Wes Harlan"
node src/cli.ts chat send researcher "Is the 12 hour steep time right?"
node src/cli.ts group create "Launch" researcher writer --lead writer --hops 4
node src/cli.ts group send 2 "@researcher please check the draft"
node src/cli.ts group continue 2
node src/cli.ts runner start steady --rank 1 --once      run turns with the stand-in model, then exit
node src/cli.ts queue status
node src/cli.ts sweep
node src/cli.ts grant add researcher workspace.read
node src/cli.ts grant revoke researcher workspace.read
node src/cli.ts approval list
node src/cli.ts approval approve 1 [--always]
node src/cli.ts routine add writer digest --weekdays 09:00 --prompt "Summarise yesterday."
node src/cli.ts routine tick
```

To use a real model, pass a function of the type `ModelCall` (in `src/model.ts`) to `runOnce` in place of `standInModel`. The queue does not care what is behind it.

## Tests

```
npm test
npm run typecheck
```

100 tests run in a few seconds with a manual clock, so lease expiry, grace periods and schedules are tested without sleeping. They cover the concurrent claim (two connections on one database file, plus the conditional update on its own), lease expiry then failure after the last attempt, a late completion, final failures, one turn per conversation, order, placement (sticky, preferred, rank, grace), disabled and down runners, repeated messages and events, mention edge cases, the hop cap, the budget and Continue, schedule shapes and overlapping firings, grants, approval cards, workspace traversal, symlinks and caps, and the agent file round trip.

## Notes

- Everything here is invented: the agents, the people, the posts and the email address. The model is a stand-in with canned replies and fake token counts.
- The numbers above (lease, grace, hop cap, budget, caps) are defaults I chose, all in `src/config.ts` and all overridable when the app is opened.
- Tool results are appended to the reply text; the stand-in tools are `workspace.read`, `workspace.write`, `workspace.list` and `email.send`, and `email.send` records a row in an outbox table and sends nothing.
- SQLite's write lock is what makes a claim atomic, so this is a design for one database file. Several workers on one machine are safe; a network filesystem is not.
- The workspace checks resolve every existing part of a path before a write, but a symlink swapped in between the check and the write by another process is outside what it guards against.
- Node prints an experimental warning for `node:sqlite`; it is harmless.

## Licence

MIT
