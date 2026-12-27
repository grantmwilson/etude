// Test routes: tests (decks taken once and scored) and their sittings.
import type { Hono } from "hono";
import { EtudeError, type Etude } from "../core/engine.ts";
import { body, positiveId } from "./http.ts";
import { testDeckIds, testsFor } from "../core/tests-store.ts";

function position(value: unknown): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new EtudeError("position must be a whole number from 0");
  return n;
}

function testName(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new EtudeError("test is required");
  return value;
}

export function testRoutes(app: Hono, etude: Etude) {
  // Made on first use, so a collection gets the tests tables only once someone uses tests.
  const tests = () => testsFor(etude);
  app.get("/api/tests", (c) => c.json({ tests: tests().list() }, 200, { "Cache-Control": "no-store" }));
  app.get("/api/tests/one", (c) => c.json(tests().get(testName(c.req.query("name"))), 200, { "Cache-Control": "no-store" }));
  app.post("/api/tests", async (c) => {
    const b = await body(c);
    return c.json(tests().create(testName(b.name), { settings: b.settings, description: typeof b.description === "string" ? b.description : undefined }));
  });
  app.patch("/api/tests", async (c) => {
    const b = await body(c);
    return c.json(tests().update(testName(b.test), {
      settings: b.settings,
      title: typeof b.title === "string" ? b.title : undefined,
      description: typeof b.description === "string" ? b.description : undefined,
    }));
  });
  app.post("/api/tests/delete", async (c) => {
    const b = await body(c);
    return c.json(tests().remove(testName(b.test)));
  });
  app.post("/api/tests/copy", async (c) => {
    const b = await body(c);
    const items = Array.isArray(b.items) ? b.items.map(String) : undefined;
    return c.json(tests().copyIn(testName(b.test), { deck: typeof b.deck === "string" ? b.deck : undefined, items }));
  });
  app.get("/api/tests/sittings", (c) => c.json({ sittings: tests().sittings(testName(c.req.query("test"))) }, 200, { "Cache-Control": "no-store" }));
  app.post("/api/tests/start", async (c) => {
    const b = await body(c);
    return c.json(tests().start(testName(b.test), { replayOf: b.replayOf != null ? positiveId(b.replayOf, "replayOf") : undefined }));
  });
  app.get("/api/tests/sittings/:id", (c) => c.json(tests().sitting(positiveId(c.req.param("id"), "id")), 200, { "Cache-Control": "no-store" }));
  app.get("/api/tests/sittings/:id/questions/:pos", async (c) =>
    c.json(await tests().question(positiveId(c.req.param("id"), "id"), position(c.req.param("pos"))), 200, { "Cache-Control": "no-store" }),
  );
  app.post("/api/tests/sittings/:id/questions/:pos", async (c) => {
    const b = await body(c);
    return c.json(await tests().answer(positiveId(c.req.param("id"), "id"), position(c.req.param("pos")), b.answer, { noAi: !!b.noAi }));
  });
  app.post("/api/tests/sittings/:id/questions/:pos/mark", async (c) => {
    const b = await body(c);
    const points = b.points === null ? null : Number(b.points);
    return c.json(tests().mark(positiveId(c.req.param("id"), "id"), position(c.req.param("pos")), points));
  });
  app.post("/api/tests/sittings/:id/finish", async (c) => {
    const b = await body(c);
    return c.json(await tests().finish(positiveId(c.req.param("id"), "id"), { noAi: !!b.noAi }));
  });
  app.post("/api/tests/sittings/:id/delete", (c) => c.json(tests().removeSitting(positiveId(c.req.param("id"), "id"))));
}

/** The deck list without tests, which have their own page. */
export function withoutTests<T extends { id: number }>(etude: Etude, decks: T[]): T[] {
  const tests = testDeckIds(etude.db);
  return tests.size ? decks.filter((d) => !tests.has(d.id)) : decks;
}
