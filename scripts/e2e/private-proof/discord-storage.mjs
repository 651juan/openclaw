import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const [entry, root] = process.argv.slice(2).map((p) => path.resolve(p));
const { WebSocketServer } = createRequire(path.resolve("package.json"))("ws");
const [GW, MOCK, API] = [18995, 18993, 18994];
const [BOT, USER, DM] = ["100000000000000001", "100000000000000002", "100000000000000003"];
fs.rmSync(root, { recursive: true, force: true });
const state = path.join(root, "state");
const ws = path.join(root, "ws");
const home = path.join(root, "home");
for (const dir of [state, ws, home]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const env = {
  ...process.env,
  HOME: home,
  OPENCLAW_STATE_DIR: state,
  OPENCLAW_CONFIG_PATH: path.join(state, "openclaw.json"),
  OPENAI_API_KEY: "mock-not-a-secret",
  OPENCLAW_DISABLE_BONJOUR: "1",
  OPENCLAW_NO_AUTO_UPDATE: "1",
  DISCORD_API_URL: `http://127.0.0.1:${API}/api/v10`,
  PROOF_FAULT_FILE: path.join(root, "fault"),
  PROOF_DB: path.join(state, "state/openclaw.sqlite"),
};
for (const key of ["ANTHROPIC_API_KEY", "CODEX_HOME", "NODE_OPTIONS", "DISCORD_BOT_TOKEN"]) delete env[key];
fs.writeFileSync(env.OPENCLAW_CONFIG_PATH, JSON.stringify({
  gateway: { mode: "local", port: GW, bind: "loopback", auth: { mode: "token", token: "proof" }, controlUi: { enabled: false } },
  session: { dmScope: "per-channel-peer" },
  commands: { ownerAllowFrom: [`discord:${USER}`, USER], native: true },
  messages: { visibleReplies: "automatic" },
  agents: {
    defaults: {
      workspace: ws,
      skipBootstrap: true,
      model: { primary: "openai/gpt-5.5", fallbacks: [] },
      models: { "openai/gpt-5.5": { agentRuntime: { id: "openclaw" } } },
    },
    entries: { main: {} },
  },
  models: { providers: { openai: { baseUrl: `http://127.0.0.1:${MOCK}/v1`, api: "openai-responses", models: [], request: { allowPrivateNetwork: true } } } },
  channels: { discord: { enabled: true, token: `${Buffer.from(BOT).toString("base64url")}.proof.proof`, dmPolicy: "allowlist", allowFrom: [USER] } },
}, null, 1), { mode: 0o600 });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, check, ms = 120_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) {
    const value = await Promise.resolve().then(check).catch(() => undefined);
    if (value) return value;
  }
  throw new Error(`timed out: ${what}`);
};

let next = 200000000000000000n;
const id = () => String(next++);
const user = { id: USER, username: "tester", global_name: "Tester", discriminator: "0", avatar: null, bot: false };
const bot = { id: BOT, username: "proof", global_name: null, discriminator: "0", avatar: null, bot: true };
const dm = { id: DM, type: 1, recipients: [user], last_message_id: null };
const app = { id: BOT, name: "proof", description: "", bot, owner: user, flags: (1 << 15) | (1 << 19), verify_key: "0", bot_public: false, bot_require_code_grant: false };
const commands = new Map();
const sent = [];
const requests = [];
const sockets = new Set();
let seq = 0;
const text = (body) => [body?.content, body?.data?.content, JSON.stringify(body?.components ?? body?.data?.components ?? "")].filter(Boolean).join(" ").trim();
const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString()); } catch {}
  const url = new URL(req.url, "http://x");
  const route = url.pathname.replace(/^\/api\/v10\//, "").split("/");
  requests.push(`${req.method} ${url.pathname.replace(/[A-Za-z0-9_-]{30,}/g, "<token>")}`);
  const reply = (value, status = 200) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(status === 204 ? undefined : JSON.stringify(value));
  };
  const message = () => ({ id: id(), channel_id: DM, author: bot, content: body?.content ?? body?.data?.content ?? "", timestamp: new Date().toISOString(), edited_timestamp: null, tts: false, mention_everyone: false, mentions: [], mention_roles: [], attachments: [], embeds: [], pinned: false, type: 0, components: [] });
  if (route[0] === "gateway") return reply({ url: `ws://127.0.0.1:${API}/gateway`, shards: 1, session_start_limit: { total: 1000, remaining: 1000, reset_after: 0, max_concurrency: 1 } });
  if (route[0] === "oauth2" || (route[0] === "applications" && route[1] === "@me")) return reply(app);
  if (route[0] === "users" && route[2] === "channels") return reply(dm);
  if (route[0] === "users" && route[2] === "guilds") return reply([]);
  if (route[0] === "users") return reply(route[1] === USER ? user : bot);
  if (route[0] === "applications" && route[2] === "commands") {
    if (req.method === "GET") return reply([...commands.values()]);
    if (req.method === "DELETE") { commands.delete(route[3]); return reply(null, 204); }
    if (req.method === "PUT") commands.clear();
    for (const command of Array.isArray(body) ? body : [body]) {
      const key = route[3] ?? id();
      commands.set(key, { ...command, id: key, application_id: BOT, version: "1" });
    }
    return reply(req.method === "PUT" ? [...commands.values()] : [...commands.values()].at(-1));
  }
  if (route[0] === "interactions") {
    if (body?.type === 4) sent.push(text(body));
    return url.searchParams.get("with_response") === "true"
      ? reply({ interaction: { id: route[1], type: 2 }, resource: { type: body?.type, message: message() } })
      : reply(null, 204);
  }
  if (route[0] === "webhooks") {
    if (req.method === "POST" || req.method === "PATCH") sent.push(text(body));
    return req.method === "DELETE" ? reply(null, 204) : reply(message());
  }
  if (route[0] === "channels" && route[2] === "messages") {
    if (req.method === "POST" || req.method === "PATCH") { sent.push(text(body)); return reply(message()); }
    return req.method === "GET" ? reply(route[3] ? message() : []) : reply(null, 204);
  }
  if (route[0] === "channels" && route[2]) return reply(null, 204);
  if (route[0] === "channels") return reply(dm);
  return reply({ message: "Not Found", code: 0 }, 404);
}).listen(API, "127.0.0.1");
const wss = new WebSocketServer({ server, path: "/gateway" });
wss.on("connection", (socket) => {
  socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }));
  socket.on("close", () => sockets.delete(socket));
  socket.on("message", (raw) => {
    const { op } = JSON.parse(raw.toString());
    if (op === 1) socket.send(JSON.stringify({ op: 11, d: null }));
    if (op === 6) socket.send(JSON.stringify({ op: 9, d: false }));
    if (op === 2) {
      socket.send(JSON.stringify({ op: 0, s: ++seq, t: "READY", d: { v: 10, user: bot, guilds: [], session_id: id(), resume_gateway_url: `ws://127.0.0.1:${API}/gateway`, application: { id: BOT, flags: app.flags } } }));
      sockets.add(socket);
    }
  });
});
const dispatch = (t, d) => { for (const socket of sockets) socket.send(JSON.stringify({ op: 0, s: ++seq, t, d })); };

const steps = [];
const answer = async (label, send, matches) => {
  const before = sent.length;
  send();
  const found = await until(`reply to ${label}`, () => sent.slice(before).find(matches));
  await sleep(2500);
  console.log(`  > ${label}\n  < ${found.replace(/\s+/g, " ").slice(0, 150)}`);
  return found;
};
const slash = (action) => {
  const command = [...commands.values()].find((c) => c.name === "private");
  const option = command.options[0];
  return answer(`native /private ${action}`, () => dispatch("INTERACTION_CREATE", {
    id: id(), application_id: BOT, type: 2, token: `proof-${id()}`, version: 1, channel_id: DM, channel: dm, user, locale: "en-US", entitlements: [], app_permissions: "0", authorizing_integration_owners: { 1: USER }, context: 1, attachment_size_limit: 1,
    data: { id: command.id, name: "private", type: 1, options: [{ name: option.name, type: option.type, value: action }] },
  }), (s) => /private/i.test(s));
};
const say = (word) => answer(`message "${word}"`, () => dispatch("MESSAGE_CREATE", { id: id(), channel_id: DM, channel_type: 1, author: user, content: `Please note the word ${word}.`, timestamp: new Date().toISOString(), edited_timestamp: null, tts: false, mention_everyone: false, mentions: [], mention_roles: [], attachments: [], embeds: [], pinned: false, type: 0 }), (s) => s.length > 0);

let gateway;
const start = async (connects = true) => {
  const log = fs.openSync(path.join(root, "gateway.log"), "a");
  gateway = spawn(process.execPath, ["--import", new URL("./lost-confirmation.mjs", import.meta.url).href, entry, "gateway"], { env, cwd: root, stdio: ["ignore", log, log] });
  await until("Gateway", async () => {
    if (gateway.exitCode !== null) return "exited";
    return (await fetch(`http://127.0.0.1:${GW}/readyz`)).ok;
  });
  if (gateway.exitCode !== null) throw new Error(`Gateway exited with ${gateway.exitCode}`);
  if (!connects) return;
  await connected();
};
const connected = async () => {
  await until("Discord connection and commands", () => sockets.size && [...commands.values()].some((c) => c.name === "private"));
  await sleep(2000);
};
const stop = async () => {
  const exited = new Promise((r) => gateway.once("exit", r));
  gateway.kill("SIGTERM");
  await exited;
  sockets.clear();
};
const read = (sql, ...args) => {
  const db = new DatabaseSync(path.join(state, "agents/main/agent/openclaw-agent.sqlite"), { readOnly: true });
  try { return db.prepare(sql).all(...args); } finally { db.close(); }
};
const sessions = () => {
  const out = execFileSync(process.execPath, [entry, "sessions", "--all-agents", "--limit", "all", "--json"], { env, cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 26 });
  return JSON.parse(out.slice(out.search(/[[{]/))).sessions;
};
const holder = (word) => {
  const rows = read("SELECT DISTINCT w.session_key k FROM transcript_events e JOIN session_windows w USING (session_id) WHERE instr(coalesce(e.event_json,''), ?) > 0", word);
  if (rows.length !== 1) throw new Error(`FAILED: "${word}" is stored in ${rows.length} sessions`);
  return sessions().find((s) => s.key === rows[0].k);
};
const check = (ok, what) => { steps.push({ ok: Boolean(ok), what }); if (!ok) throw new Error(`FAILED: ${what}`); console.log(`ok: ${what}`); };
const isOn = (reply) => /\bon\b/i.test(reply) && !/\boff\b\.? *$/i.test(reply);

let failed;
const replies = {};
const mock = spawn(process.execPath, ["scripts/e2e/mock-openai-server.mjs"], { env: { ...process.env, MOCK_PORT: String(MOCK) }, stdio: "ignore" });
try {
  const statePath = path.join(state, "state/openclaw.sqlite");
  const withState = (run, options = {}) => {
    const db = new DatabaseSync(statePath, { timeout: 10_000, ...options });
    try { return run(db); } finally { db.close(); }
  };
  const route = () => withState((db) => db.prepare("SELECT json_extract(value_json,'$.targetSessionKey') t FROM plugin_state_entries WHERE plugin_id='discord' AND namespace='thread-bindings'").all().map((r) => r.t), { readOnly: true });
  const refuse = (event) => withState((db) => db.exec(`CREATE TRIGGER proof_refuse BEFORE ${event} ON plugin_state_entries WHEN ${event === "INSERT" ? "NEW" : "OLD"}.namespace='thread-bindings' BEGIN SELECT RAISE(ABORT,'proof: binding write refused'); END`));
  const allow = () => withState((db) => db.exec("DROP TRIGGER proof_refuse"));
  const loseAck = (want) => fs.writeFileSync(env.PROOF_FAULT_FILE, want);
  const fired = () => { const ok = fs.existsSync(`${env.PROOF_FAULT_FILE}.fired`); fs.rmSync(`${env.PROOF_FAULT_FILE}.fired`, { force: true }); fs.rmSync(env.PROOF_FAULT_FILE, { force: true }); return ok; };
  const restart = async () => { await stop(); await start(); };
  const note = (ok, what) => { steps.push({ ok: Boolean(ok), what }); console.log(`${ok ? "ok" : "NOT OK"}: ${what}`); };
  let count = 0;
  const send = async () => { const word = `zanzibar${String.fromCharCode(97 + count++)}word`; await say(word); return holder(word); };
  const ordinary = (s) => s && s.privateSession !== true;

  await start();
  replies.notPrivate = await slash("status");
  const normal = await send();
  note(ordinary(normal) && route().length === 0, "before: a DM message is stored in the ordinary session, and no route is stored");

  refuse("INSERT");
  replies.onRefused = await slash("on");
  note(/Could not complete \/private on/.test(replies.onRefused) && /session is unchanged/.test(replies.onRefused), "storage refuses /private on: the reply says it failed and nothing changed");
  note(route().length === 0, "storage refuses /private on: no route is stored");
  note((await slash("status")) === replies.notPrivate, "storage refuses /private on: status says not private");
  note((await send())?.key === normal.key, "storage refuses /private on: the next DM message is stored in the ordinary session");
  allow();
  await restart();
  note((await slash("status")) === replies.notPrivate && (await send())?.key === normal.key, "after a restart: status and the next DM message still agree on the ordinary session");

  replies.on = await slash("on");
  replies.private = await slash("status");
  const secret = await send();
  note(secret?.privateSession === true && route()[0] === secret.key, "storage works again: /private on stores the route, and a DM message is stored in the private session");

  refuse("DELETE");
  replies.offRefused = await slash("off");
  note(/Could not complete \/private off/.test(replies.offRefused) && /still private/.test(replies.offRefused), "storage refuses /private off: the reply says the session is still private");
  note(route()[0] === secret.key && (await send())?.key === secret.key, "storage refuses /private off: the route and the next DM message stay on the private session");
  allow();
  await restart();
  note((await slash("status")) === replies.private && (await send())?.key === secret.key, "after a restart: status and the next DM message still agree on the private session");

  loseAck("exit");
  replies.offUnconfirmed = await slash("off");
  note(fired(), "the confirmation of the removal was lost after it was saved");
  note(/may already be back on its normal session/.test(replies.offUnconfirmed) && /don't rely on it being private/.test(replies.offUnconfirmed), "unconfirmed /private off: the reply doesn't claim either state");
  note(route().length === 0, "unconfirmed /private off: no route is stored");
  await restart();
  note((await slash("status")) === replies.notPrivate && ordinary(await send()), "after a restart: status says not private, and the next DM message is stored in the ordinary session");

  loseAck("enter");
  replies.onUnconfirmed = await slash("on");
  note(fired(), "the confirmation of the new route was lost after it was saved");
  note(/may already use the new private session/.test(replies.onUnconfirmed), "unconfirmed /private on: the reply doesn't claim either state");
  const stored = route()[0];
  note(stored?.includes(":private:"), "unconfirmed /private on: the private route is stored");
  await restart();
  const landed = await send();
  note((await slash("status")) === replies.private && landed?.privateSession === true && landed.key === stored, "after a restart: status says private, and the next DM message is stored in that private session");
  const logged = () => fs.readFileSync(path.join(root, "gateway.log"), "utf8").slice(logStart);
  await stop();
  const logStart = fs.readFileSync(path.join(root, "gateway.log"), "utf8").length;
  loseAck("read");
  await start(false);
  await until("Discord start result", () => sockets.size || /auto-restart attempt 1/.test(logged()));
  const waited = sockets.size === 0 && /can't read its saved conversation routes/.test(logged());
  note(fired(), "one read of the saved routes failed while Discord started");
  note(waited, "failed read at startup: Discord doesn't connect yet, and the Gateway logs why");
  await connected();
  note(/auto-restart attempt 1/.test(logged()) && !/auto-restart attempt 2/.test(logged()), "the first automatic retry connects Discord, with no manual step");
  const resumed = await send();
  note(resumed?.privateSession === true && resumed.key === stored, "after the failed read: the next DM message is stored in the same private session");
  note((await slash("status")) === replies.private, "after the failed read: status still says private");

  const activity = () => withState((db) => db.prepare("SELECT json_extract(value_json,'$.lastActivityAt') t FROM plugin_state_entries WHERE plugin_id='discord' AND namespace='thread-bindings'").get()?.t, { readOnly: true });
  await sleep(16_000);
  const before = activity();
  refuse("INSERT");
  note((await send())?.key === stored && activity() === before, "an ordinary activity save is refused once; the DM message still lands in the private session");
  allow();
  replies.offRecovered = await slash("off");
  note(/Private session closed/.test(replies.offRecovered) && route().length === 0, "storage works again, no restart: /private off removes the stored route");
  note(ordinary(await send()), "storage works again, no restart: the next DM message is stored in the ordinary session");
  await slash("on");
  const again = route()[0];
  note(again?.includes(":private:") && (await send())?.key === again, "storage works again, no restart: /private on stores a new private route");
  await restart();
  note((await slash("status")) === replies.private && (await send())?.key === again, "after a restart: status and the next DM message agree on that private session");
  await stop();
  if (steps.some((step) => !step.ok)) throw new Error("some steps failed");
} catch (error) {
  failed = error;
  console.error(error.stderr || error);
  console.error(`replies so far: ${JSON.stringify(sent.slice(-6))}`);
  console.error([...new Set(requests)].join("\n"));
  const log = path.join(root, "gateway.log");
  if (fs.existsSync(log)) console.error(fs.readFileSync(log, "utf8").slice(-5000));
} finally {
  fs.writeFileSync(path.join(root, "results.json"), JSON.stringify({ replies, steps }, null, 1));
  if (gateway && gateway.exitCode === null) gateway.kill("SIGKILL");
  mock.kill();
  wss.close();
  for (const socket of wss.clients) socket.terminate();
  server.close();
  server.closeAllConnections();
}
process.exitCode = failed ? 1 : 0;
