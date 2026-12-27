import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Etude } from "../src/core/engine.ts";
import { testDeckIds, testsFor } from "../src/core/tests-store.ts";
import { validateConfig } from "../src/core/scheduler.ts";
import { createApp } from "../src/server/app.ts";
import { run } from "../src/cli/run.ts";

async function open() {
  const dir = mkdtempSync(join(tmpdir(), "etude-tests-"));
  const e = await Etude.open(join(dir, "etude.db"), { home: dir });
  return { e, dir, done: () => (e.close(), rmSync(dir, { recursive: true, force: true })) };
}

function setup(e: Etude) {
  e.saveType({
    id: "sum-check",
    name: "Sum check",
    fields: [{ name: "n", kind: "text", required: true }],
    template: { html: "<div>{{n}}</div>" },
    grader: { kind: "script", code: "return { score: answer?.value === 'right' ? 1 : answer?.value === 'half' ? 0.5 : 0 };" },
  });
  const t = testsFor(e).create("Trig diagnostic");
  for (let i = 1; i <= 3; i++) e.upsertItem({ id: `q${i}`, type: "sum-check", deck: t.name, fields: { n: String(i) } });
  return t;
}

test("tests: a test is a deck under Tests that study never queues", async () => {
  const { e, done } = await open();
  try {
    const t = setup(e);
    assert.equal(t.name, "Tests::Trig diagnostic");
    assert.equal(t.title, "Trig diagnostic");
    // Tests change no setting of Etude's own, so a build without them reads the collection as it is.
    assert.equal(e.configFor(t.name).mode, "study");
    assert.deepEqual(validateConfig(e.deck(t.name).config ?? {}), []);
    assert.ok(testDeckIds(e.db).has(e.deck(t.name).id));
    assert.ok(testDeckIds(e.db).has(e.deck("Tests").id), "the Tests deck holding them is hidden too");
    assert.equal(testsFor(e).get("Trig diagnostic").questions, 3);
    assert.equal(e.next({}).card, null);
    assert.equal(e.counts({ deck: t.name }).new, 0);
    assert.equal(e.counts({}).new, 0);
    assert.deepEqual(testsFor(e).list().map((x) => x.title), ["Trig diagnostic"]);
    assert.throws(() => testsFor(e).create("Trig diagnostic"), /already exists/);
  } finally {
    done();
  }
});

test("tests: grades wait until Finish, then score with partial credit and no reviews", async () => {
  const { e, done } = await open();
  try {
    setup(e);
    const s = testsFor(e).start("Trig diagnostic");
    assert.equal(s.questions.length, 3);
    assert.equal(s.current, 0);
    const q = await testsFor(e).question(s.id, 0);
    assert.equal(q.card.itemId, "q1");
    assert.equal(q.grade, undefined);
    await testsFor(e).answer(s.id, 0, { value: "wrong" });
    // Back and forth: the answer can change before Finish.
    await testsFor(e).answer(s.id, 0, { value: "right" });
    await testsFor(e).answer(s.id, 2, { value: "half" });
    const mid = testsFor(e).sitting(s.id);
    assert.equal(mid.answered, 2);
    assert.ok(mid.questions.every((x) => !("grade" in x)));
    const end = await testsFor(e).finish(s.id);
    assert.equal(end.score, 1.5);
    assert.equal(end.max, 3);
    assert.equal(end.percent, 50);
    assert.equal(end.questions[1].grade?.grader.kind, "unanswered");
    await assert.rejects(testsFor(e).answer(s.id, 1, { value: "right" }), /finished/);
    assert.equal(e.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM reviews")!.n, 0);
    assert.equal(e.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM attempts")!.n, 0);
    const marked = testsFor(e).mark(s.id, 1, 1);
    assert.equal(marked.score, 2.5);
    assert.equal(testsFor(e).get("Trig diagnostic").last?.percent, 83.33);
  } finally {
    done();
  }
});

test("tests: results after each question lock it, and in-order tests refuse skipping", async () => {
  const { e, done } = await open();
  try {
    setup(e);
    testsFor(e).update("Trig diagnostic", { settings: { results: "each", navigation: false } });
    const s = testsFor(e).start("Trig diagnostic");
    await assert.rejects(testsFor(e).question(s.id, 1), /in order/);
    const graded = await testsFor(e).answer(s.id, 0, { value: "right" });
    assert.equal("grade" in graded && graded.grade?.score, 1);
    assert.equal("locked" in graded && graded.locked, true);
    await assert.rejects(testsFor(e).answer(s.id, 0, { value: "wrong" }), /already graded|in order/);
    assert.equal(testsFor(e).sitting(s.id).current, 1);
  } finally {
    done();
  }
});

test("tests: a retake with the same values reuses the seeds and order", async () => {
  const { e, done } = await open();
  try {
    setup(e);
    testsFor(e).update("Trig diagnostic", { settings: { shuffle: true } });
    const first = testsFor(e).start("Trig diagnostic");
    await testsFor(e).finish(first.id);
    const again = testsFor(e).start("Trig diagnostic", { replayOf: first.id });
    assert.equal(again.seed, first.seed);
    assert.deepEqual(again.questions.map((q) => q.cardId), first.questions.map((q) => q.cardId));
    const a = await testsFor(e).question(first.id, 0);
    const b = await testsFor(e).question(again.id, 0);
    assert.equal(a.card.seed, b.card.seed);
    assert.equal(testsFor(e).sittings("Trig diagnostic").length, 2);
  } finally {
    done();
  }
});

test("tests: a time limit finishes the sitting once it runs out", async () => {
  const { e, done } = await open();
  try {
    setup(e);
    testsFor(e).update("Trig diagnostic", { settings: { timeLimit: 0.0001 } });
    const s = testsFor(e).start("Trig diagnostic");
    await new Promise((r) => setTimeout(r, 20));
    await assert.rejects(testsFor(e).answer(s.id, 0, { value: "right" }), /time is up/);
    assert.ok(testsFor(e).sitting(s.id).finished);
  } finally {
    done();
  }
});

test("tests: copying cards in leaves the deck's own cards alone", async () => {
  const { e, done } = await open();
  try {
    e.upsertItem({ id: "b1", type: "basic", deck: "Trig", fields: { front: "sin 0", back: "0" } });
    e.upsertItem({ id: "b2", type: "basic", deck: "Trig", fields: { front: "cos 0", back: "1" } });
    testsFor(e).create("Trig check");
    const out = testsFor(e).copyIn("Trig check", { deck: "Trig" });
    assert.equal(out.copied, 2);
    assert.equal(e.item("b1").deck, "Trig");
    assert.equal(testsFor(e).get("Trig check").questions, 2);
    assert.ok(e.next({}).card, "the original deck still studies");
    assert.equal(e.counts({}).new, 2, "only the original deck's cards are new");
    testsFor(e).remove("Trig check");
    assert.equal(testsFor(e).list().length, 0);
    assert.throws(() => e.deck("Tests"), "the empty Tests deck goes with the last test");
    assert.equal(e.item("b1").deck, "Trig");
  } finally {
    done();
  }
});

test("tests: server routes and CLI", async () => {
  const { e, dir } = await open();
  try {
    setup(e);
    const app = createApp(e);
    const list = await (await app.request("/api/tests")).json();
    assert.equal(list.tests[0].title, "Trig diagnostic");
    e.upsertItem({ id: "own", type: "basic", deck: "Trig", fields: { front: "tan 0", back: "0" } });
    const decks: { name: string }[] = await (await app.request("/api/decks")).json();
    assert.ok(decks.some((d) => d.name === "Trig"));
    assert.ok(!decks.some((d) => d.name === "Tests" || d.name.startsWith("Tests::")), "the deck list leaves tests out");
    const started = await (await app.request("/api/tests/start", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ test: "Trig diagnostic" }) })).json();
    const q = await (await app.request(`/api/tests/sittings/${started.id}/questions/0`)).json();
    assert.equal(q.card.itemId, "q1");
    const saved = await app.request(`/api/tests/sittings/${started.id}/questions/0`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ answer: { value: "right" } }) });
    assert.equal(saved.status, 200);
    const fin = await (await app.request(`/api/tests/sittings/${started.id}/finish`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json();
    assert.equal(fin.score, 1);
    e.close();
    let out = "";
    const code = await run(["test", "list", "--db", join(dir, "etude.db")], { stdout: (s) => (out += s), stderr: () => {}, stdin: () => "", isTTY: false, env: {} });
    assert.equal(code, 0);
    assert.equal(JSON.parse(out)[0].last.score, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
