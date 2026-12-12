#!/usr/bin/env node
// Etude's MCP server for AI apps such as Claude, over the web.
//
// `etude mcp` only speaks stdio, so this gateway runs it as a child process and
// answers MCP's Streamable HTTP transport at /mcp (each JSON-RPC message POSTed
// and answered with JSON, no sessions or server-sent events). Apps connect by
// OAuth 2.1: they register themselves (RFC 7591), send the person to the Allow
// page (behind Caddy's login), and swap the code for tokens (PKCE, S256 only).
//
// - Read access runs `etude mcp --read-only`; write access, which the person
//   has to tick, runs `etude mcp`. Etude's own MCP rules apply to both.
// - Tool arguments that name files on the server are refused, so a connected
//   app can't read or overwrite files beside the collection.
// - Tokens are kept only as hashes, in GATEWAY_STATE (not in any backup).
//
// No dependencies beyond Node. Commands for the server:
//   node server.mjs                 run the gateway
//   node server.mjs list            connected apps
//   node server.mjs revoke ID|all   end one app's access, or every app's

import http from "node:http";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const env = process.env;
const CONFIG = {
  origin: (env.ETUDE_PUBLIC_URL || "").replace(/\/+$/, ""),
  host: env.GATEWAY_HOST || "0.0.0.0",
  port: Number(env.GATEWAY_PORT || 4620),
  stateDir: env.GATEWAY_STATE || "/state",
  login: env.ETUDE_LOGIN || "",
  allowWrite: env.ETUDE_MCP_WRITE !== "0",
  etude: env.ETUDE_MCP_COMMAND ? JSON.parse(env.ETUDE_MCP_COMMAND) : ["node", "/app/bin/etude.js", "mcp"],
  redirectHosts: ["claude.ai", "claude.com", ...(env.GATEWAY_REDIRECT_HOSTS || "").split(/[\s,]+/).filter(Boolean)],
};
const RESOURCE = `${CONFIG.origin}/mcp`;
const SCOPES = ["read", "write"];
const ACCESS_SECONDS = 3600;
const REFRESH_DAYS = 90;
const CODE_SECONDS = 300;
const PENDING_SECONDS = 600;
const MAX_BODY = 8 * 1024 * 1024;
const CALL_TIMEOUT_MS = 120_000;
const IDLE_MS = 10 * 60_000;
const MAX_CLIENTS = 100;
const REGISTER_PER_HOUR = 20;

const sha256 = (v) => createHash("sha256").update(v).digest("hex");
const sha256url = (v) => createHash("sha256").update(v).digest("base64url");
const secret = (prefix) => prefix + randomBytes(32).toString("base64url");
const now = () => Math.floor(Date.now() / 1000);
const log = (event, fields = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), event, ...fields }));

// --- State: registered apps and their connections, as one JSON file ---------------

export class Store {
  constructor(dir) {
    this.file = path.join(dir, "gateway.json");
    this.mtime = -1;
    this.data = { clients: {}, connections: {} };
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  /** Picks up changes made by `server.mjs revoke` while the gateway runs. */
  load() {
    let st;
    try {
      st = fs.statSync(this.file);
    } catch {
      return this.data;
    }
    if (st.mtimeMs !== this.mtime) {
      this.data = JSON.parse(fs.readFileSync(this.file, "utf8"));
      this.data.clients ??= {};
      this.data.connections ??= {};
      this.mtime = st.mtimeMs;
    }
    return this.data;
  }
  save() {
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    this.mtime = fs.statSync(this.file).mtimeMs;
  }
  connectionBy(field, token) {
    const h = sha256(token);
    return Object.values(this.load().connections).find((c) => c[field] === h) ?? null;
  }
}

// --- `etude mcp` children, one read-only and one that writes ------------------------

export class Child {
  constructor(readOnly) {
    this.readOnly = readOnly;
    this.proc = null;
    this.pending = new Map();
    this.next = 0;
    this.idle = null;
    this.cwd = fs.mkdtempSync(path.join(os.tmpdir(), "etude-mcp-"));
  }
  start() {
    const [cmd, ...args] = CONFIG.etude;
    const proc = spawn(cmd, [...args, ...(this.readOnly ? ["--read-only"] : [])], {
      cwd: this.cwd,
      env: { ...env, ETUDE_MCP_COMMAND: undefined },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let buf = "";
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let m;
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        const p = this.pending.get(m.id);
        if (p) {
          this.pending.delete(m.id);
          clearTimeout(p.timer);
          p.resolve(m);
        }
      }
    });
    proc.stderr.on("data", (d) => process.stderr.write(d));
    proc.on("exit", (code, signal) => {
      if (this.proc === proc) this.proc = null;
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error(`etude mcp stopped (${signal ?? code})`));
      }
      this.pending.clear();
    });
    proc.stdin.on("error", () => {});
    this.proc = proc;
  }
  /** Sends one request with an id of our own, and answers with the caller's id. */
  request(msg) {
    if (!this.proc) this.start();
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.stop(), IDLE_MS).unref();
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("etude mcp took too long"));
      }, CALL_TIMEOUT_MS);
      this.pending.set(id, { resolve: (m) => resolve({ ...m, id: msg.id }), reject, timer });
      this.proc.stdin.write(JSON.stringify({ ...msg, id }) + "\n");
    });
  }
  stop() {
    clearTimeout(this.idle);
    if (this.pending.size) return;
    this.proc?.stdin.end();
    this.proc = null;
  }
}

// --- Files on the server stay out of reach ---------------------------------------

const OUT_FLAGS = new Set(["-o", "--out", "--output"]);
// Web and data: addresses are fine, and so is a picture already in the collection
// (notes_read shows those as /media/files/<sha256>.<ext>, and edits send them back).
const safeSrc = (v) => /^(https?:\/\/|data:)/i.test(v) || /^\/media\/files\/[0-9a-f]{64}\.[A-Za-z0-9]+$/.test(v);
const PICTURE_SRC = [/!\[[^\]]*\]\(\s*<?\s*([^)\s>]+)/g, /<img\b[^>]*?\bsrc\s*=\s*["']?([^"'\s>]*)/gi];
const localPicture = (s) => PICTURE_SRC.some((re) => [...s.matchAll(re)].some((m) => !safeSrc(m[1])));
const looksLikePath = (v) => /^[\/~]/.test(v) || /^file:/i.test(v) || /(^|[\\/])\.\.([\\/]|$)/.test(v) || /^[A-Za-z]:[\\/]/.test(v);

function strings(v, out = []) {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
  else if (v && typeof v === "object") Object.values(v).forEach((x) => strings(x, out));
  return out;
}

/** Why a tool call is refused here, or null. Etude's own MCP rules run after this. */
export function fileRefusal(name, args) {
  const a = args && typeof args === "object" ? args : {};
  const why = "this connector can't read or write files on the server";
  if (name === "notes_create" && a.pdf !== undefined) return `PDF notes from a file on disk: ${why}.`;
  if (strings(a).some(localPicture)) return `pictures must be https:// or data: addresses, because ${why}.`;
  if (name === "etude_run") {
    const argv = Array.isArray(a.argv) ? a.argv.map(String) : [];
    const first = argv[0] === "etude" ? 1 : 0;
    if (argv[first] === "db") return `\`etude db\` commands: ${why}.`;
    for (const tok of argv) {
      const flag = tok.split("=")[0];
      if (OUT_FLAGS.has(flag)) return `${flag}: ${why}. Leave it out and the output comes back in the answer.`;
      const parts = tok.includes("=") ? [tok, tok.slice(tok.indexOf("=") + 1)] : [tok];
      if (parts.some(looksLikePath)) return `"${tok}" looks like a file path, and ${why}.`;
    }
  }
  return null;
}

// --- HTTP helpers -------------------------------------------------------------------

function send(res, status, body, headers = {}) {
  const isText = typeof body === "string";
  res.writeHead(status, {
    "Content-Type": isText ? "text/plain; charset=utf-8" : "application/json",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  res.end(body === undefined ? undefined : isText ? body : JSON.stringify(body));
}
const oauthError = (res, status, error, description, headers) => send(res, status, { error, error_description: description }, headers);

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error("too large"), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
async function readParams(req) {
  const raw = await readBody(req);
  const type = String(req.headers["content-type"] || "");
  if (type.includes("application/json")) {
    try {
      const v = JSON.parse(raw || "{}");
      return v && typeof v === "object" && !Array.isArray(v) ? v : {};
    } catch {
      return {};
    }
  }
  return Object.fromEntries(new URLSearchParams(raw));
}

const escape = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/** Claude's own callback, an extra host from GATEWAY_REDIRECT_HOSTS, or this computer (Claude Code). */
export function allowedRedirect(uri, extraHosts = CONFIG.redirectHosts) {
  try {
    const u = new URL(uri);
    if (u.hash || u.username || u.password) return false;
    if (u.protocol === "https:") return extraHosts.includes(u.hostname);
    return u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  } catch {
    return false;
  }
}
/** Loopback redirects match whatever their port (RFC 8252); others match exactly. */
function redirectMatches(registered, given) {
  if (registered === given) return true;
  try {
    const a = new URL(registered);
    const b = new URL(given);
    const loop = ["localhost", "127.0.0.1", "[::1]"];
    return a.protocol === "http:" && b.protocol === "http:" && loop.includes(a.hostname) && a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search;
  } catch {
    return false;
  }
}

// --- The gateway -------------------------------------------------------------------

export function createGateway({ store, children }) {
  const codes = new Map(); // code hash -> grant, for CODE_SECONDS
  const usedCodes = new Map(); // code hash -> connection id, so a replayed code ends that connection
  const pending = new Map(); // Allow page id -> request
  const registrations = [];

  const sweep = () => {
    const t = now();
    for (const [k, v] of codes) if (v.expires < t) codes.delete(k);
    for (const [k, v] of usedCodes) if (v.expires < t) usedCodes.delete(k);
    for (const [k, v] of pending) if (v.expires < t) pending.delete(k);
  };

  const serverMetadata = {
    issuer: CONFIG.origin,
    authorization_endpoint: `${CONFIG.origin}/oauth/authorize`,
    token_endpoint: `${CONFIG.origin}/oauth/token`,
    registration_endpoint: `${CONFIG.origin}/oauth/register`,
    revocation_endpoint: `${CONFIG.origin}/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: SCOPES,
    authorization_response_iss_parameter_supported: true,
  };
  const resourceMetadata = {
    resource: RESOURCE,
    authorization_servers: [CONFIG.origin],
    scopes_supported: SCOPES,
    bearer_methods_supported: ["header"],
    resource_name: "Etude",
  };
  const challenge = (extra = "") =>
    `Bearer resource_metadata="${CONFIG.origin}/.well-known/oauth-protected-resource/mcp", scope="${SCOPES.join(" ")}"${extra}`;

  function issue(conn) {
    const access = secret("etg_");
    const refresh = secret("etgr_");
    conn.access_hash = sha256(access);
    conn.access_expires = now() + ACCESS_SECONDS;
    conn.refresh_hash = sha256(refresh);
    conn.refresh_expires = now() + REFRESH_DAYS * 86400;
    return { access_token: access, token_type: "Bearer", expires_in: ACCESS_SECONDS, refresh_token: refresh, scope: conn.scope.join(" ") };
  }

  async function register(req, res) {
    const t = Date.now();
    while (registrations.length && registrations[0] < t - 3600_000) registrations.shift();
    if (registrations.length >= REGISTER_PER_HOUR) return oauthError(res, 429, "invalid_request", "Too many registrations; try again later.");
    let body;
    try {
      body = JSON.parse((await readBody(req)) || "{}");
    } catch {
      return oauthError(res, 400, "invalid_client_metadata", "The body must be JSON.");
    }
    const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : [];
    if (!uris.length || uris.length > 10 || !uris.every((u) => u.length <= 2000 && allowedRedirect(u)))
      return oauthError(res, 400, "invalid_redirect_uri", `Redirects must be Claude's callback (${CONFIG.redirectHosts.join(", ")}) or http on this computer.`);
    registrations.push(t);
    const data = store.load();
    const clients = Object.values(data.clients);
    if (clients.length >= MAX_CLIENTS) {
      const inUse = new Set(Object.values(data.connections).map((c) => c.client_id));
      clients.filter((c) => !inUse.has(c.client_id)).sort((a, b) => a.created - b.created).slice(0, clients.length - MAX_CLIENTS + 1).forEach((c) => delete data.clients[c.client_id]);
    }
    const client = {
      client_id: "etc_" + randomBytes(16).toString("base64url"),
      client_name: String(body.client_name || "An AI app").slice(0, 100),
      redirect_uris: uris,
      created: now(),
    };
    data.clients[client.client_id] = client;
    store.save();
    log("register", { client: client.client_name });
    send(res, 201, {
      client_id: client.client_id,
      client_id_issued_at: client.created,
      client_name: client.client_name,
      redirect_uris: uris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    });
  }

  /** The Allow page sits behind Caddy's login, which names the person in X-Etude-Login. */
  function signedIn(req) {
    const who = String(req.headers["x-etude-login"] || "");
    return who !== "" && (!CONFIG.login || who === CONFIG.login);
  }

  function page(res, status, title, body, formTarget) {
    const csp = `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${formTarget ? " " + formTarget : ""}; frame-ancestors 'none'; base-uri 'none'`;
    res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Content-Security-Policy": csp, "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer" });
    res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escape(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;color:#222}h1{font-size:1.4rem}.box{border:1px solid #ccc;border-radius:8px;padding:1rem;margin:1rem 0}label{display:block;margin:.5rem 0}.muted{color:#666;font-size:.9rem}button{font:inherit;padding:.5rem 1.2rem;margin-right:.5rem;border-radius:6px;border:1px solid #888;background:#fff}button.go{background:#1a5fb4;color:#fff;border-color:#1a5fb4}@media(prefers-color-scheme:dark){body{background:#111;color:#eee}.box{border-color:#444}.muted{color:#aaa}button{background:#222;color:#eee}}</style></head><body>${body}</body></html>`);
  }

  async function authorize(req, res, url) {
    if (!signedIn(req)) return page(res, 403, "Sign in first", "<h1>Sign in first</h1><p>Open this page at Etude's own address, which asks for your login.</p>");
    sweep();
    const q = Object.fromEntries(url.searchParams);
    const client = store.load().clients[q.client_id];
    if (!client) return page(res, 400, "Unknown app", "<h1>Unknown app</h1><p>This app isn't registered here. Remove the connector in the app and add it again.</p>");
    if (!q.redirect_uri || !client.redirect_uris.some((r) => redirectMatches(r, q.redirect_uri)))
      return page(res, 400, "Wrong return address", "<h1>Wrong return address</h1><p>The app asked to return to an address it didn't register.</p>");
    const back = (params) => {
      const u = new URL(q.redirect_uri);
      for (const [k, v] of Object.entries({ ...params, state: q.state, iss: CONFIG.origin })) if (v !== undefined) u.searchParams.set(k, v);
      return u.toString();
    };
    const bad = (description) => send(res, 302, undefined, { Location: back({ error: "invalid_request", error_description: description }) });
    if (q.response_type !== "code") return send(res, 302, undefined, { Location: back({ error: "unsupported_response_type" }) });
    if (q.code_challenge_method !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(q.code_challenge || "")) return bad("PKCE with S256 is required.");
    if (q.resource && q.resource.replace(/\/+$/, "") !== RESOURCE) return bad("Unknown resource.");
    const asked = (q.scope || "").split(/\s+/).filter(Boolean);
    const id = randomBytes(24).toString("base64url");
    pending.set(id, { client_id: client.client_id, client_name: client.client_name, redirect_uri: q.redirect_uri, code_challenge: q.code_challenge, state: q.state, asked, expires: now() + PENDING_SECONDS });
    const host = new URL(q.redirect_uri).host;
    const writeBox = CONFIG.allowWrite
      ? `<label><input type="checkbox" name="write" value="1"> <b>Change your collection too</b>: make and edit notes, cards and decks, and everything else Etude's agent commands allow.</label>`
      : `<p class="muted">Changes are switched off on this server (ETUDE_MCP_WRITE=0).</p>`;
    page(
      res,
      200,
      "Allow access to Etude",
      `<h1>Allow ${escape(client.client_name)} to use Etude?</h1>
<p>It returns to <b>${escape(host)}</b>. Allow it only if you just added Etude as a connector there.</p>
<form method="post" action="/oauth/authorize"><input type="hidden" name="request" value="${escape(id)}">
<div class="box"><label><input type="checkbox" checked disabled> <b>Read your collection</b>: notes, decks, cards, stats and calendars.</label>${writeBox}</div>
<p class="muted">You can end its access any time by removing the connector, or on the server with <code>node server.mjs revoke all</code>.</p>
<button class="go" name="decision" value="allow">Allow</button><button name="decision" value="deny">Deny</button></form>`,
      new URL(q.redirect_uri).origin,
    );
  }

  async function approve(req, res) {
    if (!signedIn(req)) return page(res, 403, "Sign in first", "<h1>Sign in first</h1>");
    const origin = req.headers.origin;
    if (origin && origin !== "null" && origin !== CONFIG.origin) return page(res, 403, "Not allowed", "<h1>Not allowed</h1>");
    const p = await readParams(req);
    sweep();
    const r = pending.get(String(p.request || ""));
    if (!r) return page(res, 400, "Expired", "<h1>This request has expired</h1><p>Go back to the app and connect again.</p>");
    pending.delete(String(p.request));
    const u = new URL(r.redirect_uri);
    const set = (params) => {
      for (const [k, v] of Object.entries({ ...params, state: r.state, iss: CONFIG.origin })) if (v !== undefined) u.searchParams.set(k, v);
    };
    if (p.decision !== "allow") {
      set({ error: "access_denied" });
      log("deny", { client: r.client_name });
      return send(res, 302, undefined, { Location: u.toString() });
    }
    const scope = ["read", ...(CONFIG.allowWrite && p.write === "1" ? ["write"] : [])];
    const code = secret("etcode_");
    codes.set(sha256(code), { ...r, scope, expires: now() + CODE_SECONDS });
    set({ code });
    log("allow", { client: r.client_name, scope: scope.join(" ") });
    send(res, 302, undefined, { Location: u.toString() });
  }

  async function token(req, res) {
    const p = await readParams(req);
    const data = store.load();
    sweep();
    if (p.grant_type === "authorization_code") {
      const h = sha256(String(p.code || ""));
      const replay = usedCodes.get(h);
      if (replay) {
        delete data.connections[replay.connection];
        store.save();
        log("code-replayed", { connection: replay.connection });
        return oauthError(res, 400, "invalid_grant", "This code was already used; the connection it made has ended.");
      }
      const g = codes.get(h);
      if (!g) return oauthError(res, 400, "invalid_grant", "Unknown or expired code.");
      codes.delete(h);
      if (g.client_id !== p.client_id || !redirectMatches(g.redirect_uri, String(p.redirect_uri || ""))) return oauthError(res, 400, "invalid_grant", "The code was issued to another app.");
      const verifier = String(p.code_verifier || "");
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || sha256url(verifier) !== g.code_challenge) return oauthError(res, 400, "invalid_grant", "PKCE check failed.");
      if (p.resource && String(p.resource).replace(/\/+$/, "") !== RESOURCE) return oauthError(res, 400, "invalid_target", "Unknown resource.");
      const conn = { id: "etconn_" + randomBytes(9).toString("base64url"), client_id: g.client_id, client_name: g.client_name, scope: g.scope, created: now(), last_used: null };
      const out = issue(conn);
      data.connections[conn.id] = conn;
      store.save();
      usedCodes.set(h, { connection: conn.id, expires: now() + 3600 });
      log("connect", { client: conn.client_name, scope: conn.scope.join(" "), connection: conn.id });
      return send(res, 200, out);
    }
    if (p.grant_type === "refresh_token") {
      const conn = store.connectionBy("refresh_hash", String(p.refresh_token || ""));
      if (!conn || conn.refresh_expires < now() || (p.client_id && p.client_id !== conn.client_id)) return oauthError(res, 400, "invalid_grant", "Unknown or expired refresh token.");
      const out = issue(conn);
      store.save();
      return send(res, 200, out);
    }
    return oauthError(res, 400, "unsupported_grant_type", "Use authorization_code or refresh_token.");
  }

  async function revoke(req, res) {
    const p = await readParams(req);
    const t = String(p.token || "");
    const conn = store.connectionBy("access_hash", t) ?? store.connectionBy("refresh_hash", t);
    if (conn) {
      delete store.load().connections[conn.id];
      store.save();
      log("revoke", { client: conn.client_name, connection: conn.id });
    }
    send(res, 200, {});
  }

  async function mcp(req, res) {
    const auth = String(req.headers.authorization || "");
    const tok = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    const conn = tok ? store.connectionBy("access_hash", tok) : null;
    if (!conn || conn.access_expires < now()) {
      await readBody(req).catch(() => {});
      return send(res, 401, { error: "invalid_token" }, { "WWW-Authenticate": challenge(tok ? ', error="invalid_token"' : "") });
    }
    if (req.method !== "POST") return send(res, 405, "Use POST.", { Allow: "POST" });
    if (!conn.last_used || conn.last_used < now() - 300) {
      conn.last_used = now();
      store.save();
    }
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch (e) {
      if (e.status === 413) return send(res, 413, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "message too large" } });
      return send(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
    }
    const batch = Array.isArray(body);
    const msgs = batch ? body : [body];
    const writes = conn.scope.includes("write") && CONFIG.allowWrite;
    const child = writes ? children.write : children.read;
    const answers = [];
    for (const m of msgs) {
      if (!m || typeof m !== "object" || typeof m.method !== "string") continue; // responses and junk
      if (m.id === undefined || m.id === null) continue; // notifications: `etude mcp` ignores them
      const started = Date.now();
      const tool = m.method === "tools/call" ? String(m.params?.name ?? "") : undefined;
      if (tool) {
        const refused = fileRefusal(tool, m.params?.arguments);
        if (refused) {
          answers.push({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: `Not allowed: ${refused}` }], isError: true } });
          log("refused", { client: conn.client_name, tool });
          continue;
        }
      }
      try {
        answers.push(await child.request(m));
      } catch (e) {
        answers.push({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: e.message } });
      }
      log("call", { client: conn.client_name, method: m.method, tool, ms: Date.now() - started, scope: writes ? "write" : "read" });
    }
    if (!answers.length) return send(res, 202);
    send(res, 200, batch ? answers : answers[0]);
  }

  return async function handle(req, res) {
    try {
      const url = new URL(req.url, CONFIG.origin || "http://localhost");
      const p = url.pathname;
      if (p === "/healthz") return send(res, 200, "ok");
      if (req.method === "GET" && (p === "/.well-known/oauth-protected-resource" || p === "/.well-known/oauth-protected-resource/mcp")) return send(res, 200, resourceMetadata);
      if (req.method === "GET" && (p === "/.well-known/oauth-authorization-server" || p === "/.well-known/oauth-authorization-server/mcp")) return send(res, 200, serverMetadata);
      if (p === "/mcp") return await mcp(req, res);
      if (p === "/oauth/register" && req.method === "POST") return await register(req, res);
      if (p === "/oauth/authorize" && req.method === "GET") return await authorize(req, res, url);
      if (p === "/oauth/authorize" && req.method === "POST") return await approve(req, res);
      if (p === "/oauth/token" && req.method === "POST") return await token(req, res);
      if (p === "/oauth/revoke" && req.method === "POST") return await revoke(req, res);
      send(res, 404, "Not found.");
    } catch (e) {
      log("error", { message: e.message });
      if (!res.headersSent) send(res, e.status || 500, "Something went wrong.");
    }
  };
}

// --- Entry point -------------------------------------------------------------------

function cli(args) {
  const store = new Store(CONFIG.stateDir);
  const data = store.load();
  if (args[0] === "list") {
    const rows = Object.values(data.connections);
    if (!rows.length) return console.log("No apps are connected.");
    for (const c of rows) {
      const last = c.last_used ? new Date(c.last_used * 1000).toISOString().slice(0, 16).replace("T", " ") : "never";
      console.log(`${c.id}  ${c.client_name}  ${c.scope.join("+")}  connected ${new Date(c.created * 1000).toISOString().slice(0, 10)}  last used ${last} UTC`);
    }
    return;
  }
  if (args[0] === "revoke" && args[1]) {
    const ids = args[1] === "all" ? Object.keys(data.connections) : [args[1]];
    let n = 0;
    for (const id of ids) if (data.connections[id]) (delete data.connections[id], n++);
    if (args[1] === "all") data.clients = {};
    store.save();
    return console.log(n ? `Ended ${n} connection${n === 1 ? "" : "s"}.` : "No such connection.");
  }
  console.error("usage: node server.mjs [list | revoke ID|all]");
  process.exitCode = 2;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  if (args.length) cli(args);
  else {
    if (!/^https:\/\/[^/]+$/.test(CONFIG.origin) && !env.GATEWAY_INSECURE_ORIGIN) {
      console.error("ETUDE_PUBLIC_URL must be the https address people use, such as https://etude.example.com");
      process.exit(2);
    }
    const store = new Store(CONFIG.stateDir);
    store.load();
    const children = { read: new Child(true), write: new Child(false) };
    const server = http.createServer(createGateway({ store, children }));
    server.requestTimeout = CALL_TIMEOUT_MS + 10_000;
    server.listen(CONFIG.port, CONFIG.host, () => log("listening", { port: CONFIG.port, resource: RESOURCE, write: CONFIG.allowWrite }));
    const stop = () => {
      server.close();
      server.closeIdleConnections();
      children.read.stop();
      children.write.stop();
      setTimeout(() => process.exit(0), 500).unref();
    };
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
  }
}
