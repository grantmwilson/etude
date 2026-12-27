// The Tests pages' calls to /api/tests. They stay out of the `api` object so they load with those pages only.
import { call, qs } from "./client";
import type { TestQuestion, TestSettings, TestSitting, TestSittingRow, TestSummary } from "./types/tests";

export type { TestQuestion, TestSettings, TestSitting, TestSittingRow, TestSummary } from "./types/tests";

export const testsApi = {
  tests: () => call<{ tests: TestSummary[] }>("GET", "/api/tests"),
  test: (name: string) => call<TestSummary>("GET", `/api/tests/one${qs({ name })}`),
  createTest: (name: string, settings: Partial<TestSettings>, description?: string) => call<TestSummary>("POST", "/api/tests", { name, settings, description }),
  updateTest: (test: string, patch: { settings?: Partial<TestSettings>; title?: string; description?: string }) => call<TestSummary>("PATCH", "/api/tests", { test, ...patch }),
  deleteTest: (test: string) => call<{ deleted: string }>("POST", "/api/tests/delete", { test }),
  copyIntoTest: (test: string, deck: string) => call<{ test: string; copied: number; items: string[] }>("POST", "/api/tests/copy", { test, deck }),
  testSittings: (test: string) => call<{ sittings: TestSittingRow[] }>("GET", `/api/tests/sittings${qs({ test })}`),
  startTest: (test: string, replayOf?: number) => call<TestSitting>("POST", "/api/tests/start", { test, replayOf }),
  testSitting: (id: number) => call<TestSitting>("GET", `/api/tests/sittings/${id}`),
  testQuestion: (id: number, pos: number) => call<TestQuestion>("GET", `/api/tests/sittings/${id}/questions/${pos}`),
  answerTestQuestion: (id: number, pos: number, answer: unknown) => call<TestQuestion | { sitting: number; position: number; answered: true; saved: string }>("POST", `/api/tests/sittings/${id}/questions/${pos}`, { answer }),
  markTestQuestion: (id: number, pos: number, points: number | null) => call<TestSitting>("POST", `/api/tests/sittings/${id}/questions/${pos}/mark`, { points }),
  finishTest: (id: number) => call<TestSitting>("POST", `/api/tests/sittings/${id}/finish`, {}),
  deleteTestSitting: (id: number) => call<{ deleted: number }>("POST", `/api/tests/sittings/${id}/delete`, {}),
};
