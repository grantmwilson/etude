// End-to-end test of the MCP gateway against a scratch collection.
//   node --test selfhost/mcp-gateway/gateway.test.mjs     (Node 24, from the repository root)
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const home = fs.mkdtempSync(path.join(os.tmpdir(), "etude-gw-home-"));
const state = fs.mkdtempSync(path.join(os.tmpdir(), "etude-gw-state-"));
const etude = path.join(repo, "bin/etude.js");
execFileSync(process.execPath, [etude, "deck", "create", "Gateway test"], { env: { ...process.env, ETUDE_HOME: home } });

let base, server, children;
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";

before(async () => {
  Object.assign(process.env, {
    ETUDE_HOME: home,
    ETUDE_LOGIN: "grant",
    GATEWAY_STATE: state,
    ETUDE_PUBLIC_URL: "http://127.0.0.1:4699",
    ETUDE_MCP_COMMAND: JSON.stringify([process.execPath, etude, "mcp"]),
  });
  const { createGateway, Store, Child } = await import("./server.mjs");
  children = { read: new Child(true), write: new Child(false) };
  server = http.createServer(createGateway({ store: new Store(state), children }));
  await new Promise((r) => server.listen(4699, "127.0.0.1", r));
  base = "http://127.0.0.1:4699";
});
after(() => {
  children.read.stop();
  children.write.stop();
  server.close();
  server.closeAllConnections();
});

const req = (p, opts = {}) => fetch(base + p, { redirect: "manual", ...opts });
const form = (o) => ({ method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o).toString() });

async function connect({ write = false } = {}) {
  const reg = await req("/oauth/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_name: "Claude", redirect_uris: [CALLBACK] }) });
  assert.equal(reg.status, 201);
  const { client_id } = await reg.json();
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const q = new URLSearchParams({ response_type: "code", client_id, redirect_uri: CALLBACK, code_challenge: challenge, code_challenge_method: "S256", state: "xyz", scope: "read write", resource: base + "/mcp" });
  const pageRes = await req("/oauth/authorize?" + q, { headers: { "X-Etude-Login": "grant" } });
  assert.equal(pageRes.status, 200);
  const html = await pageRes.text();
  assert.match(html, /claude\.ai/);
  const id = html.match(/name="request" value="([^"]+)"/)[1];
  const approve = await req("/oauth/authorize", { ...form({ request: id, decision: "allow", ...(write ? { write: "1" } : {}) }), headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Etude-Login": "grant" } });
  assert.equal(approve.status, 302);
  const loc = new URL(approve.headers.get("location"));
  assert.equal(loc.origin + loc.pathname, CALLBACK);
  assert.equal(loc.searchParams.get("state"), "xyz");
  const code = loc.searchParams.get("code");
  const tok = await req("/oauth/token", form({ grant_type: "authorization_code", code, client_id, redirect_uri: CALLBACK, code_verifier: verifier, resource: base + "/mcp" }));
  assert.equal(tok.status, 200);
  return { ...(await tok.json()), client_id, code, verifier };
}

let rpcId = 0;
async function rpc(token, method, params) {
  const r = await req("/mcp", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }) });
  assert.equal(r.status, 200);
  return r.json();
}
const call = async (token, name, args) => (await rpc(token, "tools/call", { name, arguments: args })).result;

test("discovery and the 401 that starts sign-in", async () => {
  const prm = await (await req("/.well-known/oauth-protected-resource/mcp")).json();
  assert.equal(prm.resource, base + "/mcp");
  assert.deepEqual(prm.authorization_servers, [base]);
  const as = await (await req("/.well-known/oauth-authorization-server")).json();
  assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
  const r = await req("/mcp", { method: "POST", body: "{}" });
  assert.equal(r.status, 401);
  assert.match(r.headers.get("www-authenticate"), /resource_metadata="http:\/\/127\.0\.0\.1:4699\/\.well-known\/oauth-protected-resource\/mcp"/);
});

test("registration only takes Claude's callback or this computer", async () => {
  const bad = await req("/oauth/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://evil.example/cb"] }) });
  assert.equal(bad.status, 400);
  const local = await req("/oauth/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ redirect_uris: ["http://localhost:1234/callback"] }) });
  assert.equal(local.status, 201);
});

test("the Allow page needs Caddy's login", async () => {
  const r = await req("/oauth/authorize?client_id=x");
  assert.equal(r.status, 403);
  const wrong = await req("/oauth/authorize?client_id=x", { headers: { "X-Etude-Login": "someone" } });
  assert.equal(wrong.status, 403);
});

test("read access: reads work, writes and files are refused", async () => {
  const { access_token, scope } = await connect();
  assert.equal(scope, "read");
  const init = await rpc(access_token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  assert.equal(init.result.serverInfo.name, "etude");
  const names = (await rpc(access_token, "tools/list", {})).result.tools.map((t) => t.name);
  assert.ok(names.includes("notes_read"));
  assert.ok(!names.includes("notes_create"));
  const decks = await call(access_token, "etude_run", { argv: ["deck", "list"] });
  assert.equal(decks.isError, false);
  assert.match(decks.content[0].text, /Gateway test/);
  const create = await call(access_token, "etude_run", { argv: ["deck", "create", "Nope"] });
  assert.equal(create.isError, true);
  const out = await call(access_token, "etude_run", { argv: ["deck", "list", "--out=/data/etude.db"] });
  assert.equal(out.isError, true);
  assert.match(out.content[0].text, /files on the server/);
  const abs = await call(access_token, "etude_run", { argv: ["anki", "import", "/data/.env"] });
  assert.match(abs.content[0].text, /files on the server/);
  const up = await call(access_token, "etude_run", { argv: ["pack", "import", "../../etc/passwd"] });
  assert.match(up.content[0].text, /files on the server/);
  const notify = await req("/mcp", { method: "POST", headers: { Authorization: `Bearer ${access_token}`, "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
  assert.equal(notify.status, 202);
});

test("write access, when ticked, can change the collection but not attach local files", async () => {
  const { access_token, scope } = await connect({ write: true });
  assert.equal(scope, "read write");
  const made = await call(access_token, "etude_run", { argv: ["deck", "create", "Made by the gateway"] });
  assert.equal(made.isError, false, made.content[0].text);
  const pic = await call(access_token, "notes_create", { title: "x", markdown: "![a](/data/.env)" });
  assert.equal(pic.isError, true);
  assert.match(pic.content[0].text, /pictures/);
  const page = await call(access_token, "notes_create", { title: "From Claude", markdown: "# Hi\n\n![web](https://example.com/a.png)" });
  assert.equal(page.isError, false, page.content[0].text);
  const kept = "![old](/media/files/" + "a".repeat(64) + ".png)";
  const edit = await call(access_token, "notes_append", { note: "From Claude", markdown: kept });
  assert.doesNotMatch(edit.content[0].text, /Not allowed/, "pictures already in the collection pass");
  const sneaky = await call(access_token, "notes_append", { note: "From Claude", markdown: "![x](/media/files/../../.env)" });
  assert.match(sneaky.content[0].text, /pictures/);
  const pdf = await call(access_token, "notes_create", { title: "x", pdf: "/data/a.pdf" });
  assert.equal(pdf.isError, true);
});

test("codes work once, refresh tokens rotate, revoke ends access", async () => {
  const c = await connect();
  const again = await req("/oauth/token", form({ grant_type: "authorization_code", code: c.code, client_id: c.client_id, redirect_uri: CALLBACK, code_verifier: c.verifier }));
  assert.equal(again.status, 400);
  assert.equal((await req("/mcp", { method: "POST", headers: { Authorization: `Bearer ${c.access_token}` }, body: "{}" })).status, 401, "a replayed code ends its connection");

  const d = await connect();
  const r1 = await (await req("/oauth/token", form({ grant_type: "refresh_token", refresh_token: d.refresh_token, client_id: d.client_id }))).json();
  assert.ok(r1.access_token);
  const old = await req("/oauth/token", form({ grant_type: "refresh_token", refresh_token: d.refresh_token, client_id: d.client_id }));
  assert.equal(old.status, 400);
  assert.equal((await old.json()).error, "invalid_grant");
  await req("/oauth/revoke", form({ token: r1.refresh_token }));
  assert.equal((await req("/mcp", { method: "POST", headers: { Authorization: `Bearer ${r1.access_token}` }, body: "{}" })).status, 401);
});

test("tokens are stored only as hashes", () => {
  const raw = fs.readFileSync(path.join(state, "gateway.json"), "utf8");
  assert.doesNotMatch(raw, /etg_|etgr_/);
});
