import { command, group, CliError, type Ctx } from "../registry.ts";
import { answerValue, parseJson, textInput } from "../input.ts";
import { testsFor } from "../../core/tests-store.ts";

group({ name: "test", summary: "Tests: decks of questions taken once and scored, outside spaced repetition", defaultVerb: "list" });

const SETTINGS_FLAG = {
  name: "settings",
  type: "json" as const,
  description: 'Test settings as JSON: `results` ("end" or "each"), `navigation` (back and forth between questions), `timeLimit` (minutes or null), `shuffle`.',
  placeholder: "JSON",
};

const sittingId = (raw: unknown) => {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) throw new CliError("sitting must be a positive integer");
  return n;
};
const position = (raw: unknown) => {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) throw new CliError("position must be a whole number from 0");
  return n;
};
const text = (v: unknown) => (typeof v === "string" ? v : undefined);
const settingsOf = (ctx: Ctx) => (typeof ctx.flags.settings === "string" ? parseJson(ctx.flags.settings, "--settings") : ctx.flags.settings);

command({
  name: "test list",
  summary: "Every test, with its settings, question count and how the last and best sittings went.",
  output: "array of { name, title, description, settings, questions, sittings, open, last, best, created }",
  run: (ctx) => testsFor(ctx.e).list(),
});

command({
  name: "test show",
  summary: "One test: its settings, question count and results so far.",
  args: [{ name: "test", description: "Test name (with or without `Tests::`).", required: true }],
  output: "{ name, title, description, settings, questions, sittings, open, last, best, created }",
  run: (ctx) => testsFor(ctx.e).get(ctx.args.test),
});

command({
  name: "test create",
  summary: "Make a test. Its questions are the cards of a new deck under Tests: add items there, or copy them in with `test copy`.",
  args: [{ name: "test", description: "Test name.", required: true }],
  flags: [SETTINGS_FLAG, { name: "description", type: "string", description: "What the test covers." }],
  writes: true,
  dryRun: true,
  examples: ["etude test create \"Trig diagnostic\"", "etude test create \"Unit 3 quiz\" --settings '{\"results\":\"each\",\"timeLimit\":20}'"],
  output: "the test, as `test show` prints it",
  run: (ctx) => testsFor(ctx.e).create(ctx.args.test, { settings: settingsOf(ctx), description: text(ctx.flags.description) }),
});

command({
  name: "test set",
  summary: "Change a test's settings, title or description. Running sittings keep the settings they started with.",
  args: [{ name: "test", description: "Test name.", required: true }],
  flags: [SETTINGS_FLAG, { name: "title", type: "string", description: "New title." }, { name: "description", type: "string", description: "New description." }],
  writes: true,
  dryRun: true,
  examples: ["etude test set \"Trig diagnostic\" --settings '{\"shuffle\":true}'"],
  output: "the test, as `test show` prints it",
  run: (ctx) => testsFor(ctx.e).update(ctx.args.test, { settings: settingsOf(ctx), title: text(ctx.flags.title), description: text(ctx.flags.description) }),
});

command({
  name: "test copy",
  summary: "Copy cards into a test as new questions. The originals, and their study schedule, stay as they are.",
  args: [{ name: "test", description: "Test name.", required: true }],
  flags: [
    { name: "from", type: "string", description: "Copy every item of this deck (not its subdecks).", placeholder: "DECK" },
    { name: "items", type: "string", description: "Copy these comma-separated item ids instead.", placeholder: "ID,ID,..." },
  ],
  writes: true,
  dryRun: true,
  examples: ["etude test copy \"Trig diagnostic\" --from Math::Trig"],
  output: "{ test, copied, items }",
  run(ctx) {
    const items = typeof ctx.flags.items === "string" ? ctx.flags.items.split(",").map((s: string) => s.trim()).filter(Boolean) : undefined;
    if (!ctx.flags.from && !items?.length) throw new CliError("give --from DECK or --items");
    return testsFor(ctx.e).copyIn(ctx.args.test, { deck: ctx.flags.from, items });
  },
});

command({
  name: "test delete",
  summary: "Delete a test, its questions and every sitting.",
  args: [{ name: "test", description: "Test name.", required: true }],
  writes: true,
  dryRun: true,
  confirm: true,
  output: "{ deleted }",
  run: (ctx) => testsFor(ctx.e).remove(ctx.args.test),
});

command({
  name: "test start",
  summary: "Start a sitting. Each sitting gets new values unless --replay gives a past sitting to repeat with the same values.",
  args: [{ name: "test", description: "Test name.", required: true }],
  flags: [{ name: "replay", type: "number", description: "A past sitting of this test: same values and question order.", placeholder: "SITTING" }],
  writes: true,
  output: "the sitting, as `test sitting` prints it",
  run: (ctx) => testsFor(ctx.e).start(ctx.args.test, { replayOf: ctx.flags.replay != null ? sittingId(ctx.flags.replay) : undefined }),
});

command({
  name: "test sittings",
  summary: "A test's sittings, newest first, with their scores.",
  args: [{ name: "test", description: "Test name.", required: true }],
  output: "array of { id, started, finished, replayOf, score?, max, percent? }",
  run: (ctx) => testsFor(ctx.e).sittings(ctx.args.test),
});

command({
  name: "test sitting",
  summary: "Where a sitting stands: its questions, which are answered, and grades once they may be shown.",
  args: [{ name: "sitting", description: "Sitting id.", required: true }],
  output: "{ id, test, title, started, finished, deadline, seed, settings, questions, answered, current, score?, max?, percent? }",
  run: (ctx) => testsFor(ctx.e).sitting(sittingId(ctx.args.sitting)),
});

command({
  name: "test question",
  summary: "One question of a sitting: the card's view, any saved answer, and its grade when the sitting may show it.",
  args: [
    { name: "sitting", description: "Sitting id.", required: true },
    { name: "position", description: "Question position, from 0.", required: true },
  ],
  writes: true,
  output: "{ sitting, position, total, card, answer, answered, locked, grade?, key?, points? }",
  run: (ctx) => testsFor(ctx.e).question(sittingId(ctx.args.sitting), position(ctx.args.position)),
});

command({
  name: "test answer",
  summary: "Save an answer. When the test shows results after each question, it's graded now and locked.",
  args: [
    { name: "sitting", description: "Sitting id.", required: true },
    { name: "position", description: "Question position, from 0.", required: true },
    { name: "answer", description: "The answer, as `study submit` takes it (`-` reads stdin).", required: true },
  ],
  flags: [{ name: "no-ai", type: "boolean", description: "Use only local graders." }],
  writes: true,
  output: "{ sitting, position, answered, saved } or, graded, the question as `test question` prints it",
  run(ctx) {
    const raw = textInput(ctx, ctx.args.answer, undefined) ?? "";
    return testsFor(ctx.e).answer(sittingId(ctx.args.sitting), position(ctx.args.position), answerValue(raw), { noAi: !!ctx.flags["no-ai"] });
  },
});

command({
  name: "test finish",
  summary: "Finish a sitting: grade every answer (AI-graded ones too) and score it. Unanswered questions score 0.",
  args: [{ name: "sitting", description: "Sitting id.", required: true }],
  flags: [{ name: "no-ai", type: "boolean", description: "Use only local graders; AI-graded answers then wait for a self mark." }],
  writes: true,
  output: "the sitting, with score, max and percent",
  run: (ctx) => testsFor(ctx.e).finish(sittingId(ctx.args.sitting), { noAi: !!ctx.flags["no-ai"] }),
});

command({
  name: "test mark",
  summary: "Mark a question of a finished sitting yourself: 1 right, 0.5 partly, 0 wrong, or `clear`.",
  args: [
    { name: "sitting", description: "Sitting id.", required: true },
    { name: "position", description: "Question position, from 0.", required: true },
    { name: "points", description: "Points between 0 and 1, or `clear`.", required: true },
  ],
  writes: true,
  dryRun: true,
  output: "the sitting, with its new score",
  run(ctx) {
    const raw = String(ctx.args.points);
    const points = raw === "clear" ? null : Number(raw);
    if (points !== null && !Number.isFinite(points)) throw new CliError("points must be a number between 0 and 1, or clear");
    return testsFor(ctx.e).mark(sittingId(ctx.args.sitting), position(ctx.args.position), points);
  },
});
