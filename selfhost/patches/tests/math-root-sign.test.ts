// The workflow copies this into the patched release's test/ folder and runs it there.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { JSDOM } from "jsdom";
import katex from "katex";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

// The Math answer card with KaTeX's stylesheet before its own, as the card frame loads them.
function card(t: TestContext, latex: string) {
  const { window } = new JSDOM(
    `<style>${read("node_modules/katex/dist/katex.css")}</style><style>${read("types/math/style.css")}</style><div id="card">${read("types/math/template.html")}</div>`,
  );
  t.after(() => window.close());
  const { document } = window;
  document.querySelector(".mx-preview")!.innerHTML = katex.renderToString(latex, { output: "html" });
  const own = [...document.styleSheets[1].cssRules].filter((r) => "selectorText" in r) as unknown as { selectorText: string; style: CSSStyleDeclaration }[];
  /** What the card's own rules set on an element, later rules winning. */
  const set = (el: Element) => Object.assign({}, ...own.filter((r) => el.matches(r.selectorText)).map((r) => Object.fromEntries([...r.style].map((p) => [p, r.style.getPropertyValue(p)])))) as Record<string, string>;
  return { document, set };
}

test("the card's icon style leaves root signs and stretchy symbols in the answer preview to KaTeX", (t) => {
  const { document, set } = card(t, String.raw`2\sqrt{7}+\sqrt{\frac{1}{\sqrt{x+1}}}+\sqrt[3]{x}+\overrightarrow{AB}+\underbrace{x+y}_{n}`);
  const signs = [...document.querySelectorAll(".mx-preview svg")];
  assert.ok(signs.length >= 6, `KaTeX drew ${signs.length} symbols as SVG`);
  for (const svg of signs) assert.deepEqual(set(svg), {});
});

test("the scratchpad's icons keep their style and size", (t) => {
  const { document, set } = card(t, "x");
  const icons = { ".mx-tools svg": [4, "18px"], ".mx-scratch svg": [1, "15px"] } as const;
  for (const [selector, [count, size]] of Object.entries(icons)) {
    const found = [...document.querySelectorAll(selector)];
    assert.equal(found.length, count, selector);
    for (const svg of found) {
      const s = set(svg);
      assert.deepEqual([s.width, s.height, s.fill, s["stroke-width"], s["stroke-linecap"]], [size, size, "none", "1.8", "round"], selector);
      assert.match(s.stroke, /^currentcolor$/i);
    }
  }
});
