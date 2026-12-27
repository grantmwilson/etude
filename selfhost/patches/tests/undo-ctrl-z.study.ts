
test("Ctrl+Z on the Study page undoes the last rating and U does nothing", async (t) => {
  let undone = 0, rated = 0, frame: any;
  const api = {
    card: async () => ({ ...card }), counts: async () => ({ new: 1 }), settings: async () => ({}),
    submit: async () => result, rate: async () => ({ reviewId: ++rated, due: "2030-01-01T00:00:00.000Z" }),
    undo: async () => { undone++; return null; },
  };
  const { StudyPage } = await load("pages/study.tsx", { ...studyMocks(api, (p) => { frame = p; }), lastReviewId: () => null });
  await mount(t)(StudyPage, { scope: {}, title: "Set", startCard: 42 });
  const tryU = async () => {
    await press("u");
    await press("U", document.body, { shiftKey: true });
    await act(async () => frame.onKey("u"));
  };
  // Undo only takes back a rating made in this session, so rate one first.
  await act(async () => frame.onSubmit("draft"));
  assert.equal(frame.mode, "result");
  await press(" ", document.body, { repeat: true });
  await press("r");
  assert.equal(rated, 1, "r on a card without ratings goes on to the next card");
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
