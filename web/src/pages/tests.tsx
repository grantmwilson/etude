// Tests: decks that are taken once and scored, instead of studied on a schedule. This page lists them,
// makes new ones and shows a test's settings and past sittings. Taking a test is in test-run.tsx.
import { useCallback, useEffect, useState } from "react";
import { Copy, Pencil, Play, Plus, RotateCcw, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Block, EmptyState, Field, Page, PageHeader, Section } from "@/components/page";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { api, type DeckNode, type TestSettings, type TestSittingRow, type TestSummary } from "@/lib/api";
import { testsApi } from "@/lib/tests-api";
import { useI18n } from "@/lib/i18n";
import { navigate } from "@/lib/router";

const enc = encodeURIComponent;
const SELECT = "h-9 rounded-full border border-[var(--et-tile-border)] bg-[var(--et-tile-bg)] px-3 text-sm";

export function TestsPage({ test }: { test?: string }) {
  return test ? <TestDetail key={test} name={test} /> : <TestList />;
}

/** Starts a sitting (or opens the one in progress) and goes to it. */
async function take(name: string, open: number | null, replayOf?: number) {
  try {
    const id = open != null && replayOf == null ? open : (await testsApi.startTest(name, replayOf)).id;
    navigate(`/test?sitting=${id}`);
  } catch (e) {
    toast.error((e as Error).message);
  }
}

function TestList() {
  const { t, fmtNumber, fmtPercent } = useI18n();
  const [tests, setTests] = useState<TestSummary[] | null>(null);
  const [creating, setCreating] = useState(false);
  const load = useCallback(() => {
    testsApi.tests().then((r) => setTests(r.tests)).catch((e) => toast.error((e as Error).message));
  }, []);
  useEffect(load, [load]);

  return (
    <Page>
      <PageHeader
        title={t("tests.title")}
        description={t("tests.description")}
        actions={<Button size="sm" onClick={() => setCreating(true)}><Plus className="size-4" />{t("tests.new")}</Button>}
      />
      {creating && (
        <Section title={t("tests.new")} className="mb-8">
          <SettingsForm
            withTitle
            submitLabel={t("tests.create")}
            onCancel={() => setCreating(false)}
            onSubmit={async (s, title) => {
              const made = await testsApi.createTest(title, s);
              navigate(`/tests?test=${enc(made.name)}`);
            }}
          />
        </Section>
      )}
      {!tests && <div className="et-shimmer h-36 rounded-xl" />}
      {tests?.length === 0 && !creating && (
        <EmptyState title={t("tests.emptyTitle")} action={<Button size="sm" onClick={() => setCreating(true)}><Plus className="size-4" />{t("tests.new")}</Button>}>
          {t("tests.emptyDescription")}
        </EmptyState>
      )}
      {!!tests?.length && (
        <Section divided>
          {tests.map((x) => (
            <div key={x.name} className="flex flex-wrap items-center gap-3 px-4 py-3.5 sm:px-5">
              <button className="min-w-0 flex-1 text-left" onClick={() => navigate(`/tests?test=${enc(x.name)}`)}>
                <div className="truncate text-sm font-medium">{x.title}</div>
                <div className="text-[13px] text-muted-foreground">
                  {t("tests.questionCount", { count: x.questions, n: fmtNumber(x.questions) })}
                  {x.best ? ` · ${t("tests.best", { percent: fmtPercent(x.best.percent / 100) })}` : ""}
                </div>
              </button>
              <Button size="sm" variant={x.open != null ? "default" : "outline"} disabled={!x.questions} onClick={() => take(x.name, x.open)}>
                <Play className="size-4" />{x.open != null ? t("tests.continue") : t("tests.take")}
              </Button>
            </div>
          ))}
        </Section>
      )}
    </Page>
  );
}

function SettingsForm({ initial, withTitle, initialTitle = "", submitLabel, onSubmit, onCancel }: {
  initial?: TestSettings;
  withTitle?: boolean;
  initialTitle?: string;
  submitLabel: string;
  onSubmit(s: TestSettings, title: string): Promise<void>;
  onCancel?(): void;
}) {
  const { t } = useI18n();
  const [title, setTitle] = useState(initialTitle);
  const [s, setS] = useState<TestSettings>(initial ?? { results: "end", navigation: true, timeLimit: null, shuffle: false });
  const [limit, setLimit] = useState(initial?.timeLimit != null ? String(initial.timeLimit) : "");
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || (withTitle && !title.trim())) return;
    const minutes = limit.trim() ? Number(limit) : null;
    if (minutes != null && (!Number.isFinite(minutes) || minutes <= 0)) {
      toast.error(t("tests.limitInvalid"));
      return;
    }
    setBusy(true);
    try {
      await onSubmit({ ...s, timeLimit: minutes }, title.trim());
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form onSubmit={submit}>
      {withTitle && (
        <Block>
          <Field label={t("tests.nameLabel")} htmlFor="test-title">
            <Input id="test-title" value={title} autoFocus onChange={(e) => setTitle(e.target.value)} placeholder={t("tests.namePlaceholder")} />
          </Field>
        </Block>
      )}
      <Block
        title={t("tests.resultsLabel")}
        description={t("tests.resultsHint")}
        stackAside
        aside={
          <select className={SELECT} value={s.results} onChange={(e) => setS({ ...s, results: e.target.value === "each" ? "each" : "end" })} aria-label={t("tests.resultsLabel")}>
            <option value="end">{t("tests.resultsEnd")}</option>
            <option value="each">{t("tests.resultsEach")}</option>
          </select>
        }
      />
      <Block title={t("tests.navigationLabel")} description={t("tests.navigationHint")} aside={<Switch checked={s.navigation} onCheckedChange={(v) => setS({ ...s, navigation: v })} aria-label={t("tests.navigationLabel")} />} />
      <Block title={t("tests.shuffleLabel")} description={t("tests.shuffleHint")} aside={<Switch checked={s.shuffle} onCheckedChange={(v) => setS({ ...s, shuffle: v })} aria-label={t("tests.shuffleLabel")} />} />
      <Block
        title={t("tests.limitLabel")}
        description={t("tests.limitHint")}
        stackAside
        aside={<Input className="w-28" inputMode="decimal" value={limit} onChange={(e) => setLimit(e.target.value)} placeholder={t("tests.limitNone")} aria-label={t("tests.limitLabel")} />}
      />
      <Block>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" size="sm" disabled={busy || (withTitle && !title.trim())}>{submitLabel}</Button>
          {onCancel && <Button type="button" size="sm" variant="ghost" onClick={onCancel}>{t("tests.cancel")}</Button>}
        </div>
      </Block>
    </form>
  );
}

function TestDetail({ name }: { name: string }) {
  const { t, fmtNumber, fmtPercent, fmtDateTime } = useI18n();
  const [test, setTest] = useState<TestSummary | null>(null);
  const [sittings, setSittings] = useState<TestSittingRow[]>([]);
  const [decks, setDecks] = useState<DeckNode[]>([]);
  const [from, setFrom] = useState("");
  const [editing, setEditing] = useState(false);
  const load = useCallback(() => {
    testsApi.test(name).then(setTest).catch((e) => toast.error((e as Error).message));
    testsApi.testSittings(name).then((r) => setSittings(r.sittings)).catch(() => {});
  }, [name]);
  useEffect(load, [load]);
  useEffect(() => {
    api.decks().then((all) => setDecks(all.filter((d) => !d.archived && d.mode !== "test" && d.cards > 0))).catch(() => {});
  }, []);

  if (!test) return <Page><div className="et-shimmer h-36 rounded-xl" /></Page>;

  const copy = async () => {
    if (!from) return;
    try {
      const r = await testsApi.copyIntoTest(test.name, from);
      toast.success(t("tests.copied", { count: r.copied, n: fmtNumber(r.copied) }));
      setFrom("");
      load();
    } catch (e) {
      toast.error((e as Error).message);
    }
  };
  const remove = async () => {
    if (!window.confirm(t("tests.deleteConfirm", { title: test.title }))) return;
    try {
      await testsApi.deleteTest(test.name);
      navigate("/tests");
    } catch (e) {
      toast.error((e as Error).message);
    }
  };
  const removeSitting = async (id: number) => {
    if (!window.confirm(t("tests.deleteSittingConfirm"))) return;
    await testsApi.deleteTestSitting(id).catch((e) => toast.error((e as Error).message));
    load();
  };
  const s = test.settings;
  const summary = [
    s.results === "each" ? t("tests.resultsEach") : t("tests.resultsEnd"),
    s.navigation ? t("tests.navigationOn") : t("tests.navigationOff"),
    s.shuffle ? t("tests.shuffleOn") : null,
    s.timeLimit ? t("tests.limitMinutes", { n: fmtNumber(s.timeLimit) }) : t("tests.limitNoneShort"),
  ].filter(Boolean).join(" · ");

  return (
    <Page>
      <PageHeader
        crumbs={[{ label: t("tests.title"), onClick: () => navigate("/tests") }]}
        title={test.title}
        description={test.description || t("tests.questionCount", { count: test.questions, n: fmtNumber(test.questions) })}
        actions={
          <Button disabled={!test.questions} onClick={() => take(test.name, test.open)}>
            <Play className="size-4 fill-current" />{test.open != null ? t("tests.continue") : t("tests.start")}
          </Button>
        }
      />
      <div className="flex flex-col gap-8">
        <Section title={t("tests.questionsTitle")} description={t("tests.questionsHint")}>
          <Block
            title={t("tests.questionCount", { count: test.questions, n: fmtNumber(test.questions) })}
            aside={<Button size="sm" variant="outline" onClick={() => navigate(`/deck?name=${enc(test.name)}`)}><Pencil className="size-4" />{t("tests.editQuestions")}</Button>}
          />
          <Block title={t("tests.copyTitle")} description={t("tests.copyHint")}>
            <div className="flex flex-wrap gap-2">
              <select className={`${SELECT} min-w-0 flex-1`} value={from} onChange={(e) => setFrom(e.target.value)} aria-label={t("tests.copyTitle")}>
                <option value="">{t("tests.copyPick")}</option>
                {decks.map((d) => <option key={d.name} value={d.name}>{d.name.split("::").join(" › ")} ({fmtNumber(d.cards)})</option>)}
              </select>
              <Button size="sm" variant="outline" disabled={!from} onClick={copy}><Copy className="size-4" />{t("tests.copy")}</Button>
            </div>
          </Block>
        </Section>

        <Section title={t("tests.settingsTitle")} aside={!editing && <Button size="xs" variant="ghost" onClick={() => setEditing(true)}><Pencil className="size-3" />{t("tests.edit")}</Button>}>
          {editing ? (
            <SettingsForm
              initial={s}
              submitLabel={t("tests.save")}
              onCancel={() => setEditing(false)}
              onSubmit={async (next) => {
                setTest(await testsApi.updateTest(test.name, { settings: next }));
                setEditing(false);
              }}
            />
          ) : (
            <Block description={summary} />
          )}
        </Section>

        <Section title={t("tests.sittingsTitle")} divided>
          {sittings.length === 0 ? (
            <EmptyState inset>{t("tests.noSittings")}</EmptyState>
          ) : (
            sittings.map((x) => (
              <div key={x.id} className="flex flex-wrap items-center gap-2 px-4 py-3 sm:px-5">
                <button className="min-w-0 flex-1 text-left" onClick={() => navigate(`/test?sitting=${x.id}`)}>
                  <div className="text-sm font-medium">
                    {x.finished ? t("tests.score", { score: fmtNumber(x.score ?? 0), max: fmtNumber(x.max), percent: fmtPercent((x.percent ?? 0) / 100) }) : t("tests.inProgress")}
                  </div>
                  <div className="text-[13px] text-muted-foreground">
                    {fmtDateTime(x.started, { dateStyle: "medium", timeStyle: "short" })}
                    {x.replayOf != null ? ` · ${t("tests.retakeTag")}` : ""}
                  </div>
                </button>
                {x.finished && (
                  <Button size="sm" variant="outline" onClick={() => take(test.name, null, x.id)} title={t("tests.retakeHint")}>
                    <RotateCcw className="size-4" />{t("tests.retake")}
                  </Button>
                )}
                <Button size="icon-sm" variant="ghost" aria-label={t("tests.deleteSitting")} title={t("tests.deleteSitting")} onClick={() => removeSitting(x.id)}>
                  <Trash2 className="size-4" />
                </Button>
              </div>
            ))
          )}
        </Section>

        <Section title={t("tests.dangerTitle")} tone="danger">
          <Block
            description={t("tests.deleteHint")}
            aside={<Button size="sm" variant="destructive" onClick={remove}><Trash2 className="size-4" />{t("tests.delete")}</Button>}
          />
        </Section>
      </div>
    </Page>
  );
}
