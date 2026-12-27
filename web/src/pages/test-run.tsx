// Taking a test: one question at a time, answers saved as you go, graded once at Finish (or after each
// question when the test is set that way). Nothing here is scheduled. After Finish it shows the results,
// where a question the grader couldn't score can be marked by hand.
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowRight, Check, ChevronLeft, ChevronRight, Clock, Loader2, RotateCcw } from "lucide-react";
import { toast } from "sonner";
import { CardFrame, type CardFrameHandle } from "@/components/card-frame";
import { EtudeLoadingScreen } from "@/components/etude-logo-fold";
import { CardStage, Eyebrow, Feedback, IconButton, shownVerdict, Slot, StudyTop, Track, useStudyTypeLabel, Verdict } from "@/components/study-shell";
import { type StudyCard, type TestQuestion, type TestSitting } from "@/lib/api";
import { testsApi } from "@/lib/tests-api";
import { useFunMode } from "@/lib/fun";
import { useI18n } from "@/lib/i18n";
import { navigate } from "@/lib/router";
import { cn } from "@/lib/utils";

const enc = encodeURIComponent;
const src = (c: StudyCard) => `/frame/${enc(c.type)}?v=${enc(c.typeVersion)}`;
const graded = (q: object): q is TestQuestion => "card" in q && !!q.card;

export function TestRunPage({ sitting: id }: { sitting: number }) {
  const { t } = useI18n();
  const [sitting, setSitting] = useState<TestSitting | null>(null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(() => {
    setFailed(false);
    testsApi.testSitting(id).then(setSitting).catch((e) => {
      setFailed(true);
      toast.error((e as Error).message);
    });
  }, [id]);
  useEffect(load, [load]);

  if (failed) {
    return (
      <div className="flex min-h-dvh flex-col items-center justify-center gap-3">
        <button className="st-pri" onClick={load}>{t("compose.retry")}</button>
        <button className="st-sec" onClick={() => navigate("/tests")}>{t("tests.backToTests")}</button>
      </div>
    );
  }
  if (!sitting) return <EtudeLoadingScreen size={96} className="min-h-dvh" />;
  if (sitting.finished) return <Results key={`r${sitting.id}`} sitting={sitting} onChange={setSitting} />;
  return <Runner key={`a${sitting.id}`} initial={sitting} onFinished={setSitting} />;
}

/** Seconds left, against the server's clock. Null without a time limit. */
function useCountdown(deadline: string | null, serverNow: string) {
  const offset = useRef(Date.parse(serverNow) - Date.now());
  const [left, setLeft] = useState<number | null>(() => (deadline ? Math.max(0, (Date.parse(deadline) - Date.now() - offset.current) / 1000) : null));
  useEffect(() => {
    if (!deadline) return;
    const tick = () => setLeft(Math.max(0, (Date.parse(deadline) - Date.now() - offset.current) / 1000));
    tick();
    const h = window.setInterval(tick, 1000);
    return () => window.clearInterval(h);
  }, [deadline]);
  return left;
}

function clock(seconds: number) {
  const s = Math.ceil(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

function Runner({ initial, onFinished }: { initial: TestSitting; onFinished(s: TestSitting): void }) {
  const { t, fmtNumber } = useI18n();
  const typeLabel = useStudyTypeLabel();
  const fun = useFunMode();
  const [sitting, setSitting] = useState(initial);
  const [pos, setPos] = useState(initial.current ?? 0);
  const [q, setQ] = useState<TestQuestion | null>(null);
  const [saving, setSaving] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [ready, setReady] = useState(true);
  const frame = useRef<CardFrameHandle>(null);
  const submitted = useRef(false);
  const settings = sitting.settings;
  const total = sitting.questions.length;
  const left = useCountdown(sitting.deadline, sitting.now);

  const refresh = useCallback(async () => {
    const s = await testsApi.testSitting(sitting.id);
    if (s.finished) onFinished(s);
    else setSitting(s);
    return s;
  }, [sitting.id, onFinished]);

  const open = useCallback(async (p: number) => {
    setQ(null);
    setReady(true);
    submitted.current = false;
    try {
      setQ(await testsApi.testQuestion(sitting.id, p));
      setPos(p);
    } catch (e) {
      toast.error((e as Error).message);
      await refresh().catch(() => {});
    }
  }, [sitting.id, refresh]);

  useEffect(() => {
    void open(initial.current ?? 0);
  }, [open, initial]);

  const finish = useCallback(async (timedOut = false) => {
    if (finishing) return;
    const blank = sitting.questions.filter((x) => !x.answered).length;
    if (!timedOut && blank && !window.confirm(t("tests.finishConfirm", { count: blank, n: fmtNumber(blank) }))) return;
    setFinishing(true);
    try {
      onFinished(await testsApi.finishTest(sitting.id));
    } catch (e) {
      toast.error((e as Error).message);
      setFinishing(false);
    }
  }, [finishing, sitting, onFinished, t, fmtNumber]);

  useEffect(() => {
    if (left === 0) {
      toast(t("tests.timeUp"));
      void finish(true);
    }
  }, [left, finish, t]);

  /** Where to go after saving: the next question without an answer, or the next one in order. */
  const nextPos = (s: TestSitting, from: number) => {
    const after = s.questions.find((x) => x.position > from && !x.answered);
    const before = s.questions.find((x) => !x.answered);
    return after?.position ?? before?.position ?? null;
  };

  const onSubmit = useCallback(async (answer: unknown) => {
    if (!q || q.locked || saving || submitted.current) return;
    submitted.current = true;
    setSaving(true);
    try {
      const r = await testsApi.answerTestQuestion(sitting.id, pos, answer);
      const s = await refresh();
      if (graded(r)) {
        setQ(r);
        if (r.grade && r.key) frame.current?.showResult({ grade: r.grade, key: r.key, answer }, { morph: r.card.showVerdict !== false });
      } else {
        const n = nextPos(s, pos);
        if (n != null) await open(n);
        else setQ({ ...q, answer, answered: true });
      }
    } catch (e) {
      submitted.current = false;
      toast.error((e as Error).message);
      await refresh().catch(() => {});
    } finally {
      setSaving(false);
    }
  }, [q, saving, sitting.id, pos, refresh, open]);

  const save = () => {
    if (!q) return;
    frame.current?.collect(true);
    // A self-graded card may have nothing to hand in: record that it was seen, to mark at the end.
    if (q.card.grader === "self") window.setTimeout(() => { if (!submitted.current) void onSubmit(null); }, 500);
  };

  const answeredAll = sitting.questions.every((x) => x.answered);
  const showResult = !!q?.locked && !!q.grade;
  const verdict = q && showResult && q.card.showVerdict !== false ? shownVerdict(q.grade?.verdict) : null;
  const eyebrow = q ? [{ text: t("tests.questionOf", { n: fmtNumber(pos + 1), total: fmtNumber(total) }), strong: true }, { text: typeLabel(q.card.type) }] : [];
  const nextAfterGraded = q ? nextPos(sitting, pos) : null;

  return (
    <div className="flex min-h-dvh w-full flex-col pb-[calc(9.5rem+env(safe-area-inset-bottom))]">
      <StudyTop title={sitting.title ?? t("tests.title")} onBack={() => navigate(sitting.test ? `/tests?test=${enc(sitting.test)}` : "/tests")} backLabel={t("tests.backToTest")}>
        {left != null && (
          <span className={cn("inline-flex items-center gap-1 text-sm tabular-nums", left < 60 && "text-destructive")} role="timer" aria-label={t("tests.timeLeft")}>
            <Clock className="size-4" />{clock(left)}
          </span>
        )}
        <div className="st-prog">
          <span>{fmtNumber(sitting.answered)} / {fmtNumber(total)}</span>
          <Track value={sitting.answered / Math.max(1, total)} />
        </div>
        {settings.navigation && (
          <div className="flex items-center gap-0.5">
            <IconButton label={t("tests.previous")} onClick={() => open(pos - 1)} disabled={pos === 0 || saving}><ChevronLeft className="size-5" strokeWidth={1.8} /></IconButton>
            <IconButton label={t("tests.next")} onClick={() => open(pos + 1)} disabled={pos + 1 >= total || saving}><ChevronRight className="size-5" strokeWidth={1.8} /></IconButton>
          </div>
        )}
      </StudyTop>

      {!q && <EtudeLoadingScreen size={96} className="flex-1 pb-[54px]" />}
      {q && (
        <main className="st-stage">
          <div className="st-col">
            <CardStage
              key={`${sitting.id}:${pos}`}
              paper={false}
              eyebrow={<Eyebrow items={eyebrow} />}
              aside={verdict ? <Verdict verdict={verdict} score={q.grade?.score} /> : q.answered && !q.locked ? <span className="text-xs text-muted-foreground">{t("tests.saved")}</span> : undefined}
            >
              <CardFrame
                ref={frame}
                src={src(q.card)}
                frameKey={`${sitting.id}:${pos}:${showResult ? "r" : "a"}`}
                view={q.card.view}
                mode={showResult ? "result" : "answer"}
                answer={q.answer ?? undefined}
                result={showResult && q.grade ? { grade: q.grade, key: q.key ?? {}, answer: q.answer } : null}
                autoFocus
                onReady={setReady}
                onSubmit={showResult ? undefined : onSubmit}
                onError={(m) => toast.error(t("study.toast.cardError"), { description: m })}
              />
            </CardStage>
            {showResult && q.grade?.feedback && q.card.showVerdict !== false && <Feedback text={q.grade.feedback} fun={fun} />}
            {q.answered && !q.locked && <p className="text-center text-xs text-muted-foreground">{t("tests.savedHint")}</p>}
            {settings.navigation && total > 1 && (
              <nav aria-label={t("tests.questionsTitle")} className="mt-2 flex flex-wrap justify-center gap-1.5">
                {sitting.questions.map((x) => (
                  <button
                    key={x.position}
                    onClick={() => open(x.position)}
                    disabled={saving}
                    aria-current={x.position === pos ? "step" : undefined}
                    aria-label={t("tests.goTo", { n: fmtNumber(x.position + 1) })}
                    className={cn(
                      "size-8 rounded-full border text-xs tabular-nums transition-colors",
                      x.position === pos ? "border-foreground font-semibold" : "border-[var(--et-tile-border)]",
                      x.answered ? "bg-foreground/10" : "bg-transparent text-muted-foreground",
                    )}
                  >
                    {fmtNumber(x.position + 1)}
                  </button>
                ))}
              </nav>
            )}
          </div>
        </main>
      )}

      {q && (
        <Slot>
          <div className="st-row">
            <button className="st-sec" onClick={() => finish()} disabled={finishing || saving}>
              {finishing ? <Loader2 className="size-4 animate-spin" /> : <Check className="size-4" />}{t("tests.finish")}
            </button>
            {showResult ? (
              nextAfterGraded != null ? (
                <button className="st-pri" onClick={() => open(nextAfterGraded)}>{t("tests.next")} <ArrowRight className="size-4" /></button>
              ) : null
            ) : answeredAll && q.answered ? (
              <button className="st-pri" onClick={() => finish()} disabled={finishing}>{t("tests.finishAndScore")} <ArrowRight className="size-4" /></button>
            ) : (
              <button className="st-pri" onClick={save} disabled={saving || (!ready && q.card.grader !== "self")}>
                {saving ? <Loader2 className="size-4 animate-spin" /> : null}
                {settings.results === "each" ? t("tests.check") : q.answered ? t("tests.update") : t("tests.saveAnswer")}
              </button>
            )}
          </div>
        </Slot>
      )}
    </div>
  );
}

function Results({ sitting, onChange }: { sitting: TestSitting; onChange(s: TestSitting): void }) {
  const { t, fmtNumber, fmtPercent } = useI18n();
  const fun = useFunMode();
  const [qs, setQs] = useState<TestQuestion[] | null>(null);
  useEffect(() => {
    let live = true;
    Promise.all(sitting.questions.map((x) => testsApi.testQuestion(sitting.id, x.position)))
      .then((r) => live && setQs(r))
      .catch((e) => toast.error((e as Error).message));
    return () => {
      live = false;
    };
  }, [sitting.id, sitting.questions]);

  const mark = async (p: number, points: number | null) => {
    try {
      const s = await testsApi.markTestQuestion(sitting.id, p, points);
      setQs((cur) => cur?.map((x) => (x.position === p ? { ...x, mark: points, points: points ?? x.grade?.score ?? 0 } : x)) ?? cur);
      onChange(s);
    } catch (e) {
      toast.error((e as Error).message);
    }
  };
  const retake = async () => {
    if (!sitting.test) return;
    try {
      navigate(`/test?sitting=${(await testsApi.startTest(sitting.test, sitting.id)).id}`);
    } catch (e) {
      toast.error((e as Error).message);
    }
  };
  const back = () => navigate(sitting.test ? `/tests?test=${enc(sitting.test)}` : "/tests");

  return (
    <div className="flex min-h-dvh w-full flex-col pb-16">
      <StudyTop title={sitting.title ?? t("tests.title")} onBack={back} backLabel={t("tests.backToTest")} />
      <main className="st-stage">
        <div className="st-col gap-8">
          <header className="st-rise flex flex-col items-center gap-2 py-6 text-center">
            {sitting.timedOut && <p className="text-sm text-muted-foreground">{t("tests.timeUp")}</p>}
            <h2 className="st-serif text-5xl font-semibold tracking-tight">{fmtPercent((sitting.percent ?? 0) / 100)}</h2>
            <p className="text-muted-foreground">{t("tests.points", { score: fmtNumber(sitting.score ?? 0), max: fmtNumber(sitting.max ?? 0) })}</p>
            {!!sitting.needsMark && <p className="text-sm text-muted-foreground">{t("tests.needsMark", { count: sitting.needsMark, n: fmtNumber(sitting.needsMark) })}</p>}
            <div className="mt-3 flex flex-wrap justify-center gap-3">
              {sitting.test && <button className="st-sec !max-w-full !flex-none" onClick={retake} title={t("tests.retakeHint")}><RotateCcw className="size-4" />{t("tests.retake")}</button>}
              <button className="st-pri" onClick={back}>{t("tests.backToTest")}</button>
            </div>
          </header>
          {!qs && <Loader2 className="mx-auto size-6 animate-spin text-muted-foreground" />}
          {qs?.map((q) => {
            const v = q.card.showVerdict !== false ? shownVerdict(q.grade?.verdict) : null;
            const unscored = q.grade?.score == null;
            return (
              <section key={q.position} className="flex flex-col gap-3">
                <CardStage
                  paper={false}
                  enter={false}
                  eyebrow={<Eyebrow items={[{ text: t("tests.questionOf", { n: fmtNumber(q.position + 1), total: fmtNumber(q.total) }), strong: true }, { text: t("tests.pointsShort", { n: fmtNumber(q.points ?? 0) }) }]} />}
                  aside={!unscored && v ? <Verdict verdict={v} score={q.grade?.score} /> : undefined}
                >
                  {q.answered ? (
                    <CardFrame
                      src={src(q.card)}
                      frameKey={`${q.sitting}:${q.position}:done`}
                      view={q.card.view}
                      mode="result"
                      answer={q.answer}
                      result={q.grade ? { grade: q.grade, key: q.key ?? {}, answer: q.answer } : null}
                      autoFocus={false}
                    />
                  ) : (
                    <p className="py-4 text-sm text-muted-foreground">{t("tests.notAnswered")}</p>
                  )}
                </CardStage>
                {q.grade?.feedback && q.card.showVerdict !== false && q.grade.grader.kind !== "unanswered" && <Feedback text={q.grade.feedback} fun={fun} />}
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="text-muted-foreground">{unscored && q.mark == null ? t("tests.markPrompt") : t("tests.markOverride")}</span>
                  {([1, 0.5, 0] as const).map((p) => (
                    <button
                      key={p}
                      className={cn("rounded-full border px-3 py-1 text-xs transition-colors", q.mark === p ? "border-foreground bg-foreground/10 font-semibold" : "border-[var(--et-tile-border)] hover:bg-foreground/5")}
                      onClick={() => mark(q.position, p)}
                    >
                      {p === 1 ? t("tests.markRight") : p === 0.5 ? t("tests.markPartly") : t("tests.markWrong")}
                    </button>
                  ))}
                  {q.mark != null && <button className="text-xs text-muted-foreground underline" onClick={() => mark(q.position, null)}>{t("tests.markClear")}</button>}
                </div>
              </section>
            );
          })}
        </div>
      </main>
    </div>
  );
}
