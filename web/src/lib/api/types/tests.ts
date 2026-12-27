// Tests: decks of questions taken once and scored. The server side is src/core/tests-store.ts.
import type { Grade, StudyCard } from "./study";

export interface TestSettings {
  results: "end" | "each";
  navigation: boolean;
  timeLimit: number | null;
  shuffle: boolean;
}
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
export interface TestSittingRow {
  id: number;
  started: string;
  finished: string | null;
  replayOf: number | null;
  score?: number;
  max: number;
  percent?: number;
}
export interface TestSitting {
  id: number;
  test: string | null;
  title: string | null;
  started: string;
  finished: string | null;
  deadline: string | null;
  seed: number;
  replayOf: number | null;
  settings: TestSettings;
  questions: { position: number; cardId: number; answered: boolean; grade?: Grade; points?: number; needsMark?: boolean; mark?: number }[];
  answered: number;
  current: number | null;
  score?: number;
  max?: number;
  percent?: number;
  needsMark?: number;
  now: string;
  timedOut?: boolean;
}
export interface TestQuestion {
  sitting: number;
  position: number;
  total: number;
  card: StudyCard;
  answer: unknown;
  answered: boolean;
  locked: boolean;
  grade?: Grade;
  key?: Record<string, unknown> | null;
  points?: number;
  mark?: number | null;
}
