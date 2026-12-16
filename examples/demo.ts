// A scripted run of the queue with three invented agents, two workers and a stand-in model.
// It needs no network and no key, and it writes its transcript to examples/demo-output.txt.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent } from "../src/agents.ts";
import { decideCard, listCards } from "../src/approvals.ts";
import { openApp } from "../src/app.ts";
import type { App } from "../src/app.ts";
import { manualClock } from "../src/clock.ts";
import { createConversation, directChatFor, getConversation, listMessages } from "../src/conversations.ts";
import { decideRequest, fileAccessRequest } from "../src/grants.ts";
import { standInModel } from "../src/model.ts";
import { claim, queueCounts, requireRun } from "../src/queue.ts";
import { continueGroup, sendHumanMessage, sweepAll } from "../src/router.ts";
import { checkIn, registerRunner } from "../src/runners.ts";
import { runOnce } from "../src/worker.ts";

const clock = manualClock(Date.UTC(2026, 11, 1, 9, 0, 0));
const home = mkdtempSync(join(tmpdir(), "runq-demo-"));
const app = openApp({ home, clock });
const out: string[] = [];
const seen = new Map<number, number>();
let explained = false;

function say(line = ""): void {
  const t = new Date(clock.now()).toISOString().slice(11, 19);
  out.push(line ? `[${t}] ${line}` : "");
}

function heading(title: string): void {
  out.push("", `== ${title} ==`);
}

function newMessages(chatId: number): void {
  const after = seen.get(chatId) ?? 0;
  for (const m of listMessages(app, chatId).filter((x) => x.id > after)) {
    if (m.authorKind !== "human") say(`  ${m.author}: ${m.text.replace(/\n/g, " | ")}`);
    seen.set(chatId, m.id);
  }
}

const model = standInModel({
  writer: [
    "Here is a first draft of the cold brew post. @researcher can you check the claims?",
    "Revised draft with the second line softened. Ready to publish.",
  ],
  researcher: ["Checked: the 12 hour steep and the 2 to 1 ratio hold up. @reviewer please read it for tone."],
  reviewer: [
    "Tone is warm and clear. @writer please soften the second line.",
    "The headline is fine at seven words.",
    { text: "Sending the final copy to the editor.", toolCalls: [{ name: "email.send", args: { to: "editor@example.com", subject: "Cold brew post", body: "Final copy attached." } }] },
    { text: "Sending the final copy to the editor.", toolCalls: [{ name: "email.send", args: { to: "editor@example.com", subject: "Cold brew post", body: "Final copy attached." } }] },
  ],
});

/** Both workers check in, then each asks for work in turn. */
async function round(chatId: number): Promise<void> {
  for (const name of ["steady", "spare"]) checkIn(app, name);
  for (const name of ["spare", "steady"]) {
    const report = await runOnce(app, name, model);
    if (!report) {
      if (name === "spare" && !explained) say("worker spare: nothing to claim (steady is the better live place, and the grace period has not passed)");
      if (name === "spare") explained = true;
      continue;
    }
    say(`worker ${name}: turn ${report.run.id} for ${report.run.agent}, attempt ${report.run.attempts}, ${report.outcome}`);
    clock.advance(2000);
  }
  newMessages(chatId);
}

function agent(slug: string, name: string, description: string, tools: string[] = []): void {
  createAgent(app, slug, { name, description, tools, model: "medium", body: `You are ${name}, ${description}.` });
}

heading("Setup");
agent("researcher", "Ines Calder", "a careful fact checker");
agent("writer", "Wes Harlan", "a copywriter who leads the group", []);
agent("reviewer", "Rue Okafor", "an editor who reads for tone", ["email.send"]);
registerRunner(app, { name: "steady", rank: 1 });
registerRunner(app, { name: "spare", rank: 2 });
say("agents: researcher, writer (lead), reviewer");
say("workers: steady (rank 1), spare (rank 2); the hop cap for the group is 3");

heading("1. A group chat: hand-offs and the hop pause");
const group = createConversation(app, { kind: "group", title: "Cold brew launch", members: ["researcher", "writer", "reviewer"], lead: "writer", hopCap: 3 });
say("human: Draft a short post about our new cold brew kit.");
sendHumanMessage(app, group.id, "Draft a short post about our new cold brew kit.");
say("nobody was named, so the lead (writer) is queued");
for (let i = 0; i < 3; i++) await round(group.id);
let state = getConversation(app, group.id);
say(`chat paused: ${state?.paused}; still waiting to speak: ${state?.waiting.join(", ")}`);
say(`worker steady asks for work: ${claim(app, "steady") === null ? "nothing, because the chat is paused" : "unexpected turn"}`);
say("human presses Continue");
continueGroup(app, group.id);
await round(group.id);
state = getConversation(app, group.id);
say(`paused: ${state?.paused ?? "no"}; waiting: ${state?.waiting.length ? state.waiting.join(", ") : "nobody, the reply named no one, so the exchange ends"}`);

heading("2. A killed worker and recovery");
const reviewerChat = directChatFor(app, "reviewer");
say("human (direct chat with reviewer): Is the headline too long?");
const sent = sendHumanMessage(app, reviewerChat.id, "Is the headline too long?");
checkIn(app, "steady");
checkIn(app, "spare");
const doomed = claim(app, "steady");
say(`worker steady claims turn ${doomed?.id}, holds a ${app.cfg.leaseMs / 1000}s lease, then is killed before it can report`);
clock.advance(30_000);
say("30s later: the lease has not expired, so the sweep leaves it alone");
say(`sweep: requeued ${sweepAll(app).requeued.length}`);
clock.advance(31_000);
checkIn(app, "spare");
const swept = sweepAll(app);
say(`sweep after expiry: requeued turn ${swept.requeued.join(", ")}; runners marked down: ${swept.down.length ? swept.down.join(", ") : "none"}`);
say(`turn ${sent.runs[0]?.id} error note: ${requireRun(app, sent.runs[0]?.id ?? 0).error}`);
const report = await runOnce(app, "spare", model);
say(`worker spare: turn ${report?.run.id}, attempt ${report?.run.attempts}, ${report?.outcome}`);
newMessages(reviewerChat.id);

heading("3. A tool: denied, requested, granted, approved");
say("human: Please email the final copy to the editor.");
sendHumanMessage(app, reviewerChat.id, "Please email the final copy to the editor.");
checkIn(app, "spare");
await runOnce(app, "spare", model);
newMessages(reviewerChat.id);
const request = fileAccessRequest(app, "reviewer", "email.send", "I need to send the final copy to the editor");
say(`reviewer files access request ${request.id} for email.send`);
decideRequest(app, request.id, "accepted", "human");
say("human accepts the request, so a live grant now exists");
say("human: Please email the final copy to the editor, thanks.");
sendHumanMessage(app, reviewerChat.id, "Please email the final copy to the editor, thanks.");
clock.advance(1000);
checkIn(app, "spare");
await runOnce(app, "spare", model);
newMessages(reviewerChat.id);
const card = listCards(app, "pending")[0];
say(`approval card ${card?.id} is pending: ${card?.tool} to ${String(card?.args["to"])}; nothing has been sent`);
const first = decideCard(app, card?.id ?? 0, "approved", "human");
say(`human approves: ${first.card.result}`);
const second = decideCard(app, card?.id ?? 0, "approved", "human");
say(`a second decision changes nothing (changed: ${second.changed})`);

heading("Queue at the end");
const counts = queueCounts(app);
say(`queued ${counts.queued}, leased ${counts.leased}, done ${counts.done}, failed ${counts.failed}`);

const text = `${out.join("\n").trim()}\n`;
writeFileSync(join(import.meta.dirname, "demo-output.txt"), text);
console.log(text);
app.close();
rmSync(home, { recursive: true, force: true });
