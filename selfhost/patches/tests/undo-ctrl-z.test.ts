// The workflow copies this into the patched release's test/ folder and runs it there.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { JSDOM } from "jsdom";

const src = readFileSync(new URL("../runtime/runtime.js", import.meta.url), "utf8");

// The card frame's own key handling, with what it sends to the app collected.
function frame(t: TestContext, html = '<input type="text">') {
  const { window } = new JSDOM(html, { runScripts: "outside-only" });
  t.after(() => window.close());
  const sent: string[] = [];
  Object.assign(window, { send: (_type: string, data: { key: string }) => sent.push(data.key) });
  window.eval(src.slice(src.indexOf("function isEmptyField("), src.indexOf("function splitResultBlocks(")) + "\nforwardKeys()");
  const { body } = window.document;
  const press = async (key: string, target: Element = body, options = {}) => {
    const e = new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options });
    target.dispatchEvent(e);
    await new Promise((resolve) => window.setTimeout(resolve, 0));
    return e;
  };
  const type = (field: HTMLInputElement, value: string) => {
    field.value = value;
    field.dispatchEvent(new window.Event("input", { bubbles: true }));
  };
  return { body, sent, press, type, fields: [...body.querySelectorAll("input")] };
}
const ctrl = { ctrlKey: true };

test("U isn't sent to the app before or after the answer; the other keys still are", async (t) => {
  const { body, sent, press } = frame(t);
  for (const mode of ["answer", "result"]) {
    body.dataset.mode = mode;
    await press("u");
    await press("U", body, { shiftKey: true });
  }
  assert.deepEqual(sent, []);
  for (const key of ["r", "-", "=", "@", "!"]) await press(key);
  assert.deepEqual(sent, ["r", "-", "=", "@", "!"]);
});

test("Ctrl+Z (or Cmd+Z) outside a field asks for undo once, unless the card used it", async (t) => {
  const { body, sent, press } = frame(t);
  body.dataset.mode = "answer";
  await press("z", body, ctrl);
  await press("z", body, { metaKey: true });
  assert.deepEqual(sent, ["Undo", "Undo"]);
  await press("z", body, { ...ctrl, repeat: true });
  await press("z", body, { ...ctrl, shiftKey: true });
  await press("z");
  body.addEventListener("keydown", (e) => e.preventDefault());
  await press("z", body, ctrl);
  assert.equal(sent.length, 2);
});

test("Ctrl+Z in an answer box undoes the last rating only while nothing has been typed on the card", async (t) => {
  const { body, sent, press, type, fields: [first, second] } = frame(t, '<input type="text"><input type="text">');
  body.dataset.mode = "answer";
  await press("z", first, ctrl);
  assert.deepEqual(sent, ["Undo"]);
  type(first, "Fe");
  // Left to the browser, which takes back the typing.
  assert.equal((await press("z", first, ctrl)).defaultPrevented, false);
  await press("z", second, ctrl);
  type(first, "");
  await press("z", first, ctrl);
  assert.deepEqual(sent, ["Undo"]);
});

test("Ctrl+Z leaves a box that came filled in alone", async (t) => {
  const { body, sent, press, fields: [field] } = frame(t, '<input type="text" value="Fe">');
  body.dataset.mode = "answer";
  await press("z", field, ctrl);
  assert.deepEqual(sent, []);
});
