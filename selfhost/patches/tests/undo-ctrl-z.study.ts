
// The workflow adds this to the end of the patched release's test/sweep-ui-shell.test.ts, for its Study page set-up.
test("Ctrl+Z on the Study page undoes the last rating and U does nothing", async (t) => {
  let undone = 0, frame: any;
  const api = {
    card: async () => ({ ...card }), counts: async () => ({ new: 1 }), settings: async () => ({}),
    submit: async () => result, undo: async () => { undone++; return null; },
  };
  const { StudyPage } = await load("pages/study.tsx", studyMocks(api, (p) => { frame = p; }));
  await mount(t)(StudyPage, { scope: {}, title: "Set", startCard: 42 });
  const tryU = async () => {
    await press("u");
    await press("U", document.body, { shiftKey: true });
    await act(async () => frame.onKey("u"));
  };
  await tryU();
  assert.equal(undone, 0);
  await press("z", document.body, { ctrlKey: true });
  assert.equal(undone, 1);
  await act(async () => frame.onKey("Undo"));
  assert.equal(undone, 2);
  await act(async () => frame.onSubmit("draft"));
  assert.equal(frame.mode, "result");
  await tryU();
  assert.equal(undone, 2);
  await press("z", document.body, { ctrlKey: true });
  assert.equal(undone, 3);
});
