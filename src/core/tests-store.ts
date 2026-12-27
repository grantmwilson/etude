// Tests: a deck of questions taken once and scored, outside spaced repetition.
//
// A test is a deck under "Tests" with a row in the tests table. Its cards are never queued for study and its answers
// never become reviews or attempts, so FSRS and the stats ignore them. Each sitting keeps its own answers and grades here.
// Tests keep to their own tables and change no deck setting, so a version without them reads a test as an ordinary deck.
import { EtudeError } from "./errors.ts";
import type { Db } from "./db.ts";
import type { Etude } from "./engine.ts";
import type { StudyGrade } from "./engine-contracts.ts";
import { deckParts, hashString, parse } from "./util.ts";

export const TESTS_ROOT = "Tests";

export interface TestSettings {
  /** "end": grades show only after Finish. "each": a question is graded, and locked, as soon as it's answered. */
  results: "end" | "each";
  /** Moving back and forth between questions. Off: questions are answered in order. */
  navigation: boolean;
  /** Minutes allowed for a sitting, or null for no limit. */
  timeLimit: number | null;
  /** Shuffle the question order for each sitting. */
  shuffle: boolean;
}

export const DEFAULT_TEST_SETTINGS: TestSettings = { results: "end", navigation: true, timeLimit: null, shuffle: false };

export const TESTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS tests (
  deck_id   INTEGER PRIMARY KEY REFERENCES decks(id) ON DELETE CASCADE,
  settings  TEXT NOT NULL DEFAULT '{}',
  created   TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS test_sittings (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  deck_id   INTEGER NOT NULL REFERENCES decks(id) ON DELETE CASCADE,
  started   TEXT NOT NULL,
  finished  TEXT,
  deadline  TEXT,
  seed      INTEGER NOT NULL,
  settings  TEXT NOT NULL,
  replay_of INTEGER,
  score     REAL,
  max       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS test_sittings_deck ON test_sittings(deck_id, started);
CREATE TABLE IF NOT EXISTS test_answers (
  sitting_id INTEGER NOT NULL REFERENCES test_sittings(id) ON DELETE CASCADE,
  position   INTEGER NOT NULL,
  card_id    INTEGER NOT NULL,
  seed       INTEGER NOT NULL,
  shown      TEXT,
  answer     TEXT,
  answered   TEXT,
  grade      TEXT,
  key        TEXT,
  mark       REAL,
  PRIMARY KEY (sitting_id, position)
);
`;

export function ensureTestsSchema(db: Db) {
  if (!db.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'test_answers'")) db.tx(() => db.sql.exec(TESTS_SCHEMA));
}

/**
 * The decks that are tests, and the Tests deck that holds them while it has no cards of its own. Study, Home and the
 * deck lists leave these out. Reads only: a collection that never had a test has no tests table and gets none.
 */
export function testDeckIds(db: Db): Set<number> {
  const ids = new Set<number>();
  if (!db.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tests'")) return ids;
  for (const r of db.all<{ deck_id: number }>("SELECT deck_id FROM tests")) ids.add(r.deck_id);
  if (!ids.size) return ids;
  const root = db.get<{ id: number }>("SELECT id FROM decks WHERE name = ?", TESTS_ROOT);
  if (root && !db.get("SELECT 1 FROM items WHERE deck_id = ? LIMIT 1", root.id)) ids.add(root.id);
  return ids;
}

/** The names of the decks that testDeckIds gives. */
export function testDeckNames(db: Db): Set<string> {
  const ids = testDeckIds(db);
  if (!ids.size) return new Set();
  return new Set(db.all<{ name: string }>(`SELECT name FROM decks WHERE id IN (${[...ids].map(() => "?").join(",")})`, ...ids).map((r) => r.name));
}

const stores = new WeakMap<Etude, Tests>();
/** The Tests of a collection, made once per open collection. */
export function testsFor(etude: Etude): Tests {
  let t = stores.get(etude);
  if (!t) stores.set(etude, (t = new Tests(etude)));
  else ensureTestsSchema(etude.db); // A dry run rolls back a schema it made.
  return t;
}

type SittingRow = {
  id: number;
  deck_id: number;
  started: string;
  finished: string | null;
  deadline: string | null;
  seed: number;
  settings: string;
  replay_of: number | null;
  score: number | null;
  max: number;
};
type AnswerRow = {
  sitting_id: number;
  position: number;
  card_id: number;
  seed: number;
  shown: string | null;
  answer: string | null;
  answered: string | null;
  grade: string | null;
  key: string | null;
  mark: number | null;
};

export interface TestSummary {
  name: string;
  title: string;
  description: string;
  settings: TestSettings;
  questions: number;
  sittings: number;
  open: number | null;
  last: { id: number; finished: string; score: number; max: number; percent: number } | null;
  best: { id: number; score: number; max: number; percent: number } | null;
  created: string;
}

/** A question's points: a self mark wins, then the grade's score; a question still waiting on a self mark counts 0. */
function pointsOf(a: Pick<AnswerRow, "mark" | "grade">): number {
  if (a.mark != null) return a.mark;
  const g = parse<StudyGrade | null>(a.grade, null);
  return typeof g?.score === "number" ? g.score : 0;
}

const iso = (d = new Date()) => d.toISOString();
const round = (n: number) => Math.round(n * 100) / 100;

function shuffled<T>(list: T[], seed: number): T[] {
  const out = list.slice();
  let s = seed >>> 0 || 1;
  const rand = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export function checkSettings(input: unknown, base: TestSettings = DEFAULT_TEST_SETTINGS): TestSettings {
  if (input == null) return { ...base };
  if (typeof input !== "object" || Array.isArray(input)) throw new EtudeError("test settings must be an object");
  const s = input as Record<string, unknown>;
  const out = { ...base };
  for (const k of Object.keys(s)) if (!(k in DEFAULT_TEST_SETTINGS)) throw new EtudeError(`unknown test setting "${k}"`);
  if (s.results !== undefined) {
    if (s.results !== "end" && s.results !== "each") throw new EtudeError('results must be "end" or "each"');
    out.results = s.results;
  }
  if (s.navigation !== undefined) {
    if (typeof s.navigation !== "boolean") throw new EtudeError("navigation must be true or false");
    out.navigation = s.navigation;
  }
  if (s.shuffle !== undefined) {
    if (typeof s.shuffle !== "boolean") throw new EtudeError("shuffle must be true or false");
    out.shuffle = s.shuffle;
  }
  if (s.timeLimit !== undefined) {
    if (s.timeLimit !== null && (typeof s.timeLimit !== "number" || !Number.isFinite(s.timeLimit) || s.timeLimit <= 0 || s.timeLimit > 24 * 60)) {
      throw new EtudeError("timeLimit must be null or minutes between 0 and 1440");
    }
    out.timeLimit = s.timeLimit;
  }
  return out;
}

export class Tests {
  private readonly etude: Etude;
  private readonly getNow: () => Date;

  constructor(etude: Etude, opts: { now?: () => Date } = {}) {
    this.etude = etude;
    this.getNow = opts.now ?? (() => new Date());
    ensureTestsSchema(etude.db);
    this.dropOldMode();
  }

  /** Early builds marked tests with deck mode "test", which Etude itself doesn't know. The tests table says it now. */
  private dropOldMode() {
    for (const id of testDeckIds(this.db)) {
      const deck = this.db.get<{ name: string; config: string | null }>("SELECT name, config FROM decks WHERE id = ?", id);
      const config = parse<Record<string, unknown>>(deck?.config, {});
      if (!deck || config.mode !== "test") continue;
      const { mode: _mode, ...rest } = config;
      this.etude.updateDeck(id, { config: rest });
    }
  }

  private get db() { return this.etude.db; }
  private nowIso() { return iso(this.getNow()); }

  /** The full deck name for a test title, or the name itself when it's already under Tests. */
  deckName(name: string): string {
    const trimmed = deckParts(name).join("::");
    if (!trimmed) throw new EtudeError("a test needs a name");
    return trimmed === TESTS_ROOT || trimmed.startsWith(TESTS_ROOT + "::") ? trimmed : `${TESTS_ROOT}::${trimmed}`;
  }

  private testRow(name: string) {
    const deck = this.deckName(name);
    const row = this.db.get<{ deck_id: number; settings: string; created: string; name: string; description: string }>(
      "SELECT t.deck_id, t.settings, t.created, d.name, d.description FROM tests t JOIN decks d ON d.id = t.deck_id WHERE d.name = ?",
      deck,
    );
    if (!row) throw new EtudeError(`no test "${deck.slice(TESTS_ROOT.length + 2) || deck}"`, 404);
    return row;
  }

  /** Tests are taken as they are: no adaptive challenge changes what a question asks. */
  private markTestDeck(deck: string) {
    const current = this.etude.deck(deck).config ?? {};
    if (current.adaptiveChallenge === false) return;
    this.etude.updateDeck(deck, { config: { ...current, adaptiveChallenge: false } });
  }

  /** Makes a test. Its questions are the cards of the deck it creates under Tests. */
  create(name: string, opts: { settings?: unknown; description?: string } = {}) {
    const deck = this.deckName(name);
    if (deck === TESTS_ROOT) throw new EtudeError("a test needs a name");
    const settings = checkSettings(opts.settings);
    return this.db.tx(() => {
      if (this.db.get("SELECT 1 FROM decks WHERE name = ?", deck)) throw new EtudeError(`"${deck}" already exists`, 409);
      this.etude.ensureDeck(TESTS_ROOT);
      const id = this.etude.ensureDeck(deck);
      this.markTestDeck(deck);
      if (opts.description !== undefined) this.etude.updateDeck(deck, { description: opts.description });
      this.db.run("INSERT INTO tests (deck_id, settings, created) VALUES (?, ?, ?)", id, JSON.stringify(settings), this.nowIso());
      return this.get(deck);
    });
  }

  /** Every test, newest first, with how it went last time. */
  list(): TestSummary[] {
    const rows = this.db.all<{ deck_id: number; name: string }>(
      "SELECT t.deck_id, d.name FROM tests t JOIN decks d ON d.id = t.deck_id WHERE d.archived = 0 ORDER BY t.created DESC",
    );
    return rows.map((r) => this.get(r.name));
  }

  get(name: string): TestSummary {
    const row = this.testRow(name);
    const questions = this.questionIds(row.deck_id).length;
    const done = this.db.all<SittingRow>("SELECT * FROM test_sittings WHERE deck_id = ? AND finished IS NOT NULL ORDER BY finished DESC", row.deck_id);
    const open = this.db.get<{ id: number }>("SELECT id FROM test_sittings WHERE deck_id = ? AND finished IS NULL ORDER BY started DESC LIMIT 1", row.deck_id);
    const pct = (s: SittingRow) => (s.max ? round(((s.score ?? 0) / s.max) * 100) : 0);
    const last = done[0] ? { id: done[0].id, finished: done[0].finished!, score: round(done[0].score ?? 0), max: done[0].max, percent: pct(done[0]) } : null;
    let best: TestSummary["best"] = null;
    for (const s of done) if (!best || pct(s) > best.percent) best = { id: s.id, score: round(s.score ?? 0), max: s.max, percent: pct(s) };
    return {
      name: row.name,
      title: deckParts(row.name).slice(1).join("::") || row.name,
      description: row.description ?? "",
      settings: checkSettings(parse(row.settings, {})),
      questions,
      sittings: done.length,
      open: open?.id ?? null,
      last,
      best,
      created: row.created,
    };
  }

  update(name: string, patch: { settings?: unknown; title?: string; description?: string }) {
    const row = this.testRow(name);
    return this.db.tx(() => {
      if (patch.settings !== undefined) {
        const settings = checkSettings(patch.settings, checkSettings(parse(row.settings, {})));
        this.db.run("UPDATE tests SET settings = ? WHERE deck_id = ?", JSON.stringify(settings), row.deck_id);
      }
      let deck = row.name;
      if (patch.description !== undefined) this.etude.updateDeck(deck, { description: patch.description });
      if (patch.title !== undefined) {
        const next = this.deckName(patch.title);
        if (next === TESTS_ROOT) throw new EtudeError("a test needs a name");
        if (next !== deck) {
          if (this.db.get("SELECT 1 FROM decks WHERE name = ?", next)) throw new EtudeError(`"${next}" already exists`, 409);
          this.etude.updateDeck(deck, { name: next });
          deck = next;
        }
      }
      return this.get(deck);
    });
  }

  /** Deletes a test, its questions and every sitting. */
  remove(name: string) {
    const row = this.testRow(name);
    this.db.tx(() => {
      this.db.run("DELETE FROM test_sittings WHERE deck_id = ?", row.deck_id);
      this.db.run("DELETE FROM tests WHERE deck_id = ?", row.deck_id);
      this.etude.deleteDeck(row.name, { items: true });
      // The Tests deck goes with the last test, unless something else was put in it.
      const root = this.db.get<{ id: number }>("SELECT id FROM decks WHERE name = ?", TESTS_ROOT);
      if (root && !this.db.get("SELECT 1 FROM tests LIMIT 1") && !this.db.get("SELECT 1 FROM items WHERE deck_id = ? LIMIT 1", root.id)
        && !this.db.get("SELECT 1 FROM decks WHERE name >= ? AND name < ? LIMIT 1", TESTS_ROOT + "::", TESTS_ROOT + ":;")) this.etude.deleteDeck(TESTS_ROOT);
    });
    return { deleted: row.name };
  }

  /** Copies cards into a test as new questions; the originals and their schedule stay as they are. */
  copyIn(name: string, from: { deck?: string; items?: string[] }) {
    const row = this.testRow(name);
    let ids: string[];
    if (from.items?.length) ids = from.items;
    else if (from.deck) {
      const src = this.etude.deck(from.deck);
      if (src.name === row.name) throw new EtudeError("a test can't copy from itself");
      ids = this.db.all<{ id: string }>("SELECT id FROM items WHERE deck_id = ? AND archived = 0 ORDER BY ord, created", src.id).map((r) => r.id);
    } else throw new EtudeError("give a deck or items to copy from");
    const copied: string[] = [];
    this.db.tx(() => {
      for (const id of ids) {
        const it = this.etude.item(id);
        const base = `test-${id}`.slice(0, 190);
        let target = base;
        for (let n = 2; this.db.get("SELECT 1 FROM items WHERE id = ?", target); n++) target = `${base}-${n}`;
        this.etude.upsertItem({ id: target, type: it.type, deck: row.name, fields: it.fields, tags: it.tags, source: it.source, notes: it.notes });
        copied.push(target);
      }
    });
    return { test: row.name, copied: copied.length, items: copied };
  }

  /** The test's cards in deck order: every face of every item, leaving out suspended cards. */
  private questionIds(deckId: number): number[] {
    return this.db
      .all<{ id: number }>(
        `SELECT c.id FROM cards c JOIN items i ON i.id = c.item_id
         WHERE i.deck_id = ? AND i.archived = 0 AND c.suspended = 0 ORDER BY i.ord, i.created, c.face, c.id`,
        deckId,
      )
      .map((r) => r.id);
  }

  // ------------------------------------------------------------- sittings

  /** Starts a sitting. With `replayOf`, the questions get the same values (and order) as that sitting. */
  start(name: string, opts: { replayOf?: number; seed?: number } = {}) {
    const row = this.testRow(name);
    const settings = checkSettings(parse(row.settings, {}));
    let seed = opts.seed ?? Math.floor(Math.random() * 2 ** 31);
    let order: number[];
    if (opts.replayOf != null) {
      const past = this.sittingRow(opts.replayOf);
      if (past.deck_id !== row.deck_id) throw new EtudeError(`sitting ${opts.replayOf} is from another test`);
      seed = past.seed;
      const pastCards = this.db.all<{ card_id: number }>("SELECT card_id FROM test_answers WHERE sitting_id = ? ORDER BY position", past.id).map((r) => r.card_id);
      const live = new Set(this.questionIds(row.deck_id));
      order = pastCards.filter((id) => live.has(id));
      // Questions added since the past sitting go at the end.
      for (const id of live) if (!order.includes(id)) order.push(id);
    } else {
      order = this.questionIds(row.deck_id);
      if (settings.shuffle) order = shuffled(order, seed);
    }
    if (!order.length) throw new EtudeError("this test has no questions yet");
    const started = this.getNow();
    const deadline = settings.timeLimit ? iso(new Date(started.getTime() + settings.timeLimit * 60_000)) : null;
    const id = this.db.tx(() => {
      const res = this.db.run(
        "INSERT INTO test_sittings (deck_id, started, deadline, seed, settings, replay_of, max) VALUES (?, ?, ?, ?, ?, ?, ?)",
        row.deck_id,
        iso(started),
        deadline,
        seed,
        JSON.stringify(settings),
        opts.replayOf ?? null,
        order.length,
      );
      const sid = Number(res.lastInsertRowid);
      order.forEach((cardId, position) => {
        this.db.run("INSERT INTO test_answers (sitting_id, position, card_id, seed) VALUES (?, ?, ?, ?)", sid, position, cardId, hashString(`${seed}:${cardId}`) % 2 ** 31);
      });
      return sid;
    });
    return this.sitting(id);
  }

  private sittingRow(id: number): SittingRow {
    const s = this.db.get<SittingRow>("SELECT * FROM test_sittings WHERE id = ?", id);
    if (!s) throw new EtudeError(`no sitting ${id}`, 404);
    return s;
  }

  private answers(id: number) {
    return this.db.all<AnswerRow>("SELECT * FROM test_answers WHERE sitting_id = ? ORDER BY position", id);
  }

  private answerRow(id: number, position: number) {
    const a = this.db.get<AnswerRow>("SELECT * FROM test_answers WHERE sitting_id = ? AND position = ?", id, position);
    if (!a) throw new EtudeError(`no question ${position + 1} in sitting ${id}`, 404);
    return a;
  }

  /** Finishes a sitting whose time ran out. True when it did. */
  private async expire(s: SittingRow, opts: { noAi?: boolean } = {}) {
    if (s.finished || !s.deadline || this.nowIso() < s.deadline) return false;
    await this.finish(s.id, { ...opts, timedOut: true });
    return true;
  }

  /** Where a sitting stands: its questions, which are answered, and the grades it may show. */
  sitting(id: number) {
    const s = this.sittingRow(id);
    const settings = checkSettings(parse(s.settings, {}));
    const deck = this.db.get<{ name: string }>("SELECT name FROM decks WHERE id = ?", s.deck_id);
    const finished = !!s.finished;
    const rows = this.answers(id);
    const showGrades = finished || settings.results === "each";
    const questions = rows.map((a) => {
      const grade = showGrades ? parse<StudyGrade | null>(a.grade, null) : null;
      return {
        position: a.position,
        cardId: a.card_id,
        answered: a.answered != null,
        ...(grade ? { grade, points: pointsOf(a), needsMark: a.mark == null && grade.score == null } : {}),
        ...(a.mark != null && showGrades ? { mark: a.mark } : {}),
      };
    });
    const firstOpen = rows.find((a) => a.answered == null)?.position ?? null;
    return {
      id: s.id,
      test: deck?.name ?? null,
      title: deck ? deckParts(deck.name).slice(1).join("::") || deck.name : null,
      started: s.started,
      finished: s.finished,
      deadline: s.deadline,
      seed: s.seed,
      replayOf: s.replay_of,
      settings,
      questions,
      answered: rows.filter((a) => a.answered != null).length,
      current: finished ? null : settings.navigation ? firstOpen ?? 0 : firstOpen,
      ...(finished ? { score: round(s.score ?? 0), max: s.max, percent: s.max ? round(((s.score ?? 0) / s.max) * 100) : 0, needsMark: questions.filter((q) => q.needsMark).length } : {}),
      now: this.nowIso(),
    };
  }

  /** Every sitting of a test, newest first. */
  sittings(name: string) {
    const row = this.testRow(name);
    return this.db
      .all<SittingRow>("SELECT * FROM test_sittings WHERE deck_id = ? ORDER BY started DESC", row.deck_id)
      .map((s) => ({
        id: s.id,
        started: s.started,
        finished: s.finished,
        replayOf: s.replay_of,
        ...(s.finished ? { score: round(s.score ?? 0), max: s.max, percent: s.max ? round(((s.score ?? 0) / s.max) * 100) : 0 } : { max: s.max }),
      }));
  }

  /** One question of a sitting, ready to show: the card, any saved answer, and its grade when the sitting may show it. */
  async question(id: number, position: number) {
    let s = this.sittingRow(id);
    if (await this.expire(s)) s = this.sittingRow(id);
    const settings = checkSettings(parse(s.settings, {}));
    const a = this.answerRow(id, position);
    if (!s.finished && !settings.navigation && a.answered == null) {
      const first = this.answers(id).find((r) => r.answered == null)?.position;
      if (first !== undefined && position !== first) throw new EtudeError("this test is answered in order", 409);
    }
    const card = this.etude.present(a.card_id, a.seed);
    if (!s.finished && !a.shown) this.db.run("UPDATE test_answers SET shown = ? WHERE sitting_id = ? AND position = ?", this.nowIso(), id, position);
    const showGrade = !!s.finished || settings.results === "each";
    const grade = showGrade ? parse<StudyGrade | null>(a.grade, null) : null;
    return {
      sitting: id,
      position,
      total: s.max,
      card,
      answer: parse<unknown>(a.answer, null),
      answered: a.answered != null,
      locked: !!s.finished || (settings.results === "each" && a.answered != null),
      ...(grade ? { grade, key: parse<Record<string, unknown> | null>(a.key, null), points: pointsOf(a), mark: a.mark } : {}),
    };
  }

  /** Saves an answer. With results after each question it's graded now and can't be changed. */
  async answer(id: number, position: number, answer: unknown, opts: { noAi?: boolean } = {}) {
    const s = this.sittingRow(id);
    if (await this.expire(s, opts)) throw new EtudeError("time is up: the sitting was finished", 409);
    if (s.finished) throw new EtudeError("this sitting is finished", 409);
    if (answer === undefined) throw new EtudeError("answer is required");
    const settings = checkSettings(parse(s.settings, {}));
    const a = this.answerRow(id, position);
    if (settings.results === "each" && a.answered != null) throw new EtudeError("this question is already graded", 409);
    if (!settings.navigation) {
      const first = this.answers(id).find((r) => r.answered == null)?.position;
      if (a.answered != null || position !== first) throw new EtudeError("this test is answered in order", 409);
    }
    const ts = this.nowIso();
    this.db.run("UPDATE test_answers SET answer = ?, answered = ?, grade = NULL, key = NULL, mark = NULL WHERE sitting_id = ? AND position = ?", JSON.stringify(answer ?? null), ts, id, position);
    if (settings.results === "each") {
      await this.gradeOne({ ...a, answer: JSON.stringify(answer ?? null), answered: ts }, opts);
      return this.question(id, position);
    }
    return { sitting: id, position, answered: true, saved: ts };
  }

  private async gradeOne(a: AnswerRow, opts: { noAi?: boolean }) {
    let grade: StudyGrade;
    let key: unknown = null;
    if (a.answered == null) {
      grade = { score: 0, verdict: "incorrect", feedback: "Not answered.", suggested: null, grader: { kind: "unanswered" } };
    } else {
      try {
        const out = await this.etude.grade(a.card_id, a.seed, parse(a.answer, null), { noAi: opts.noAi, asOf: a.shown ?? undefined });
        grade = out.grade;
        key = out.prep.key ?? null;
        // A grader that asks for another try has no second try in a test.
        if (grade.retry) grade = { ...grade, score: 0, verdict: "incorrect", feedback: grade.feedback ?? grade.retry.hint };
      } catch (e) {
        grade = { score: null, verdict: "ungraded", feedback: `Couldn't grade this answer: ${(e as Error).message}`, suggested: null, grader: { kind: "error", error: (e as Error).message } };
      }
    }
    this.db.run("UPDATE test_answers SET grade = ?, key = ? WHERE sitting_id = ? AND position = ?", JSON.stringify(grade), key == null ? null : JSON.stringify(key), a.sitting_id, a.position);
  }

  private total(id: number) {
    return this.answers(id).reduce((sum, a) => sum + pointsOf(a), 0);
  }

  /** Grades every answer (AI-graded ones included) and scores the sitting. Unanswered questions score 0. */
  async finish(id: number, opts: { noAi?: boolean; timedOut?: boolean } = {}) {
    const s = this.sittingRow(id);
    if (s.finished) return this.sitting(id);
    for (const a of this.answers(id)) if (a.grade == null) await this.gradeOne(a, opts);
    this.db.run("UPDATE test_sittings SET finished = ?, score = ? WHERE id = ? AND finished IS NULL", this.nowIso(), this.total(id), id);
    return { ...this.sitting(id), ...(opts.timedOut ? { timedOut: true } : {}) };
  }

  /** Sets the points for a question after the sitting: 1 right, 0.5 partly, 0 wrong. Null takes the mark off. */
  mark(id: number, position: number, points: number | null) {
    const s = this.sittingRow(id);
    if (!s.finished) throw new EtudeError("finish the sitting before marking answers", 409);
    if (points !== null && (typeof points !== "number" || !Number.isFinite(points) || points < 0 || points > 1)) throw new EtudeError("points must be between 0 and 1");
    this.answerRow(id, position);
    this.db.tx(() => {
      this.db.run("UPDATE test_answers SET mark = ? WHERE sitting_id = ? AND position = ?", points, id, position);
      this.db.run("UPDATE test_sittings SET score = ? WHERE id = ?", this.total(id), id);
    });
    return this.sitting(id);
  }

  /** Deletes one sitting and its answers. */
  removeSitting(id: number) {
    this.sittingRow(id);
    this.db.run("DELETE FROM test_sittings WHERE id = ?", id);
    return { deleted: id };
  }
}
