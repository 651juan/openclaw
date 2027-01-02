import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const [entry, root, liveConfig] = process.argv.slice(2).map((p) => path.resolve(p));
const [GW, MOCK, API] = [18975, 18973, 18974];
fs.rmSync(root, { recursive: true, force: true });
const state = path.join(root, "state");
const ws = path.join(root, "ws");
const plugin = path.join(root, "proof-route");
for (const dir of [state, ws, plugin]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(plugin, "package.json"), JSON.stringify({ name: "proof-route", version: "1.0.0", type: "module", openclaw: { extensions: ["./index.js"] } }));
fs.writeFileSync(path.join(plugin, "openclaw.plugin.json"), JSON.stringify({ id: "proof-route", name: "Proof route", description: "Saves an ordinary route for another chat", activation: { onStartup: true }, configSchema: { type: "object", additionalProperties: false } }));
fs.writeFileSync(path.join(plugin, "index.js"), `
import { getSessionBindingService } from "openclaw/plugin-sdk/conversation-runtime";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
export default definePluginEntry({
  id: "proof-route",
  name: "Proof route",
  register(api) {
    api.registerCommand({
      name: "proofroute",
      description: "Save an ordinary route for another chat",
      handler: async () => {
        try {
          await getSessionBindingService().bind({
            targetSessionKey: "agent:main:another-chat",
            targetKind: "session",
            placement: "current",
            conversation: { channel: "telegram", accountId: "default", conversationId: "515151" },
          });
          return { text: "Ordinary route saved." };
        } catch (error) {
          return { text: "Ordinary route refused: " + error.message };
        }
      },
    });
  },
});
`);
const live = liveConfig ? JSON.parse(fs.readFileSync(liveConfig, "utf8")) : undefined;
const env = {
  ...process.env,
  OPENCLAW_STATE_DIR: state,
  OPENCLAW_CONFIG_PATH: path.join(state, "openclaw.json"),
  OPENAI_API_KEY: "mock-not-a-secret",
  OPENCLAW_DISABLE_BONJOUR: "1",
  OPENCLAW_NO_AUTO_UPDATE: "1",
  PROOF_FAULT_FILE: path.join(root, "fault"),
  PROOF_DB: path.join(state, "state/openclaw.sqlite"),
  PROOF_SENT: path.join(root, "replies"),
};
for (const key of ["ANTHROPIC_API_KEY", "CODEX_HOME", "NODE_OPTIONS", "TELEGRAM_BOT_TOKEN"]) delete env[key];
const telegram = live
  ? { enabled: true, botToken: live.channels.telegram.botToken, dmPolicy: "allowlist", allowFrom: live.channels.telegram.allowFrom }
  : { enabled: true, botToken: "777:fake", apiRoot: `http://127.0.0.1:${API}`, dmPolicy: "allowlist", allowFrom: ["424242"] };
fs.writeFileSync(env.OPENCLAW_CONFIG_PATH, JSON.stringify({
  gateway: { mode: "local", port: GW, bind: "loopback", auth: { mode: "token", token: "proof" }, controlUi: { enabled: false } },
  session: { dmScope: "per-channel-peer" },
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
  channels: { telegram },
  plugins: { load: { paths: [plugin] }, entries: { "proof-route": { enabled: true } } },
  ...(live ? { secrets: live.secrets } : {}),
}, null, 1), { mode: 0o600 });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, check, ms = live ? 1_800_000 : 120_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) {
    const value = await Promise.resolve().then(check).catch(() => undefined);
    if (value) return value;
  }
  throw new Error(`timed out: ${what}`);
};

const queue = [];
const waiters = [];
let next = Math.floor(Date.now() / 1000) % 1e7;
const user = { id: 424242, is_bot: false, first_name: "Tester" };
const server = live ? undefined : http.createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  let body = {};
  try { body = JSON.parse(raw); } catch {}
  const send = (result) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ ok: true, result })); };
  const method = new URL(req.url, "http://x").pathname.split("/").pop();
  if (method === "getMe") return send({ id: 777, is_bot: true, first_name: "Proof", username: "proof_test", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false });
  if (method === "getUpdates") {
    while (queue.length && queue[0].update_id < (body.offset ?? 0)) queue.shift();
    if (queue.length) return send([...queue]);
    const waiter = { send, timer: setTimeout(() => { waiters.splice(waiters.indexOf(waiter), 1); send([]); }, 5000) };
    return waiters.push(waiter);
  }
  if (/^sendMessage$|^editMessageText$/.test(method)) return send({ message_id: next++, date: Math.floor(Date.now() / 1000), chat: { id: user.id, type: "private" }, text: body.text ?? "" });
  if (method === "getWebhookInfo") return send({ url: "", has_custom_certificate: false, pending_update_count: 0 });
  if (method === "getMyCommands") return send([]);
  return send(true);
}).listen(API, "127.0.0.1");
const say = (text) => {
  if (live) return;
  const entities = text.startsWith("/") ? [{ type: "bot_command", offset: 0, length: text.split(" ")[0].length }] : undefined;
  queue.push({ update_id: next++, message: { message_id: next++, date: Math.floor(Date.now() / 1000), chat: { id: user.id, type: "private", first_name: "Tester" }, from: user, text, entities } });
  for (const waiter of waiters.splice(0)) { clearTimeout(waiter.timer); waiter.send([...queue]); }
};

let gateway;
const logFile = path.join(root, "gateway.log");
const logged = (from = 0) => (fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").slice(from) : "");
const start = async () => {
  const log = fs.openSync(logFile, "a");
  gateway = spawn(process.execPath, ["--import", new URL("./lost-confirmation.mjs", import.meta.url).href, entry, "gateway"], { env, cwd: root, stdio: ["ignore", log, log] });
  await until("Gateway", async () => {
    if (gateway.exitCode !== null) return true;
    return (await fetch(`http://127.0.0.1:${GW}/readyz`)).ok;
  });
  if (gateway.exitCode !== null) throw new Error(`Gateway exited with ${gateway.exitCode}`);
};
const stop = async () => {
  const exited = new Promise((r) => gateway.once("exit", r));
  gateway.kill("SIGTERM");
  await exited;
};
const query = (file, sql, ...args) => {
  const db = new DatabaseSync(path.join(state, file), { readOnly: true, timeout: 10_000 });
  try { return db.prepare(sql).all(...args); } finally { db.close(); }
};
const route = () => query("state/openclaw.sqlite", "SELECT json_extract(value_json,'$.targetSessionKey') t FROM plugin_state_entries WHERE plugin_id='telegram' AND namespace='telegram.thread-bindings'").map((r) => r.t);
const messages = () => query("agents/main/agent/openclaw-agent.sqlite", "SELECT DISTINCT w.session_key k, e.session_id s, e.seq n, e.event_json j FROM transcript_events e JOIN session_windows w USING (session_id) WHERE e.event_json IS NOT NULL ORDER BY e.seq")
  .map((r) => ({ key: r.k, id: `${r.s}:${r.n}`, event: JSON.parse(r.j) }))
  .filter(({ event }) => event.type === "message" && event.message.role === "user" && !/"\/(private|session|proofroute|new|status|start)\b/.test(JSON.stringify(event.message.content)));
const replies = () => logged() && fs.existsSync(env.PROOF_SENT) ? fs.readFileSync(env.PROOF_SENT, "utf8").trim().split("\n").map((l) => JSON.parse(l).text) : [];
const CONNECTED = "polling ingress started";

const steps = [];
const note = (ok, what) => { steps.push({ ok: Boolean(ok), what }); console.log(`${ok ? "ok" : "NOT OK"}: ${what}`); };
let failed;
const mock = spawn(process.execPath, ["scripts/e2e/mock-openai-server.mjs"], { env: { ...process.env, MOCK_PORT: String(MOCK) }, stdio: "ignore" });
try {
  const MAX_AGE = live ? "10m" : "2m";
  const withState = (run, options = {}) => {
    const db = new DatabaseSync(path.join(state, "state/openclaw.sqlite"), { timeout: 10_000, ...options });
    try { return run(db); } finally { db.close(); }
  };
  const WHERE = "plugin_id='telegram' AND namespace='telegram.thread-bindings'";
  const row = (key) => query("state/openclaw.sqlite", `SELECT value_json j FROM plugin_state_entries WHERE ${WHERE}`).map((r) => JSON.parse(r.j)).find((r) => r.targetSessionKey === key);
  const count = () => query("state/openclaw.sqlite", `SELECT count(*) n FROM plugin_state_entries WHERE ${WHERE}`)[0].n;
  const refuse = () => withState((db) => db.exec("CREATE TRIGGER proof_refuse BEFORE INSERT ON plugin_state_entries WHEN NEW.namespace='telegram.thread-bindings' BEGIN SELECT RAISE(ABORT,'proof: binding write refused'); END"));
  const allow = () => withState((db) => db.exec("DROP TRIGGER proof_refuse"));
  const connect = async () => {
    const from = logged().length;
    await start();
    await until("Telegram connection", () => logged(from).includes(CONNECTED));
  };
  const ask = async (text, pattern) => {
    const before = replies().length;
    if (live) console.log(`READY: send ${text}`);
    say(text);
    const reply = await until(`reply to ${text}`, () => replies().slice(before).findLast((t) => pattern.test(t)));
    console.log(`  > ${text}\n  < ${reply.replace(/\s+/g, " ").slice(0, 260)}`);
    await sleep(2000);
    return reply;
  };
  let sent = 0;
  const message = async () => {
    const seen = new Set(messages().map((m) => m.id));
    if (live) console.log("READY: send any ordinary message");
    say(`Message ${++sent}.`);
    const found = await until("DM message", () => messages().find((m) => !seen.has(m.id)));
    await sleep(4000);
    return found;
  };
  const isPrivate = (key) => JSON.parse(query("agents/main/agent/openclaw-agent.sqlite", "SELECT entry_json j FROM session_nodes WHERE session_key = ?", key)[0]?.j ?? "{}").privateSession === true;
  const enter = async () => {
    await ask("/private on", /^Started a private session/);
    return until("private route", () => route().find((key) => key.includes(":private:")));
  };

  await connect();
  let stored = await enter();
  note((await message()).key === stored && isPrivate(stored), "/private on stores the route, and a DM message is stored in the private session");

  await ask(`/session max-age ${MAX_AGE}`, /Max age set/);
  const deadline = row(stored).boundAt + row(stored).maxAgeMs;
  note(row(stored).maxAgeMs > 0, "/session max-age saves a deadline for the private route");
  refuse();
  const off = await ask("/session max-age off", /max age/i);
  const refused = /couldn.t save/.test(off);
  note(refused && /may still apply/.test(off), "storage refuses /session max-age off: the reply says the change wasn't saved and the deadline may still apply");
  note(/Max age active/.test(await ask("/session max-age", /max age/i)) && row(stored).maxAgeMs > 0, "storage refuses /session max-age off: the reported and the stored deadline agree");
  allow();
  if (refused) await ask("/session max-age off", /Max age disabled/);
  note(row(stored).maxAgeMs === 0, "storage works again: the deadline is removed from the stored route");
  await stop();
  await connect();
  const wait = deadline + 75_000 - Date.now();
  if (wait > 0) { console.log(`waiting ${Math.ceil(wait / 1000)}s, until the old deadline and one cleanup have passed`); await sleep(wait); }
  note((await message()).key === stored && route()[0] === stored, "after a restart and past the old deadline: a DM message is stored in the same private session");

  if (!route().includes(stored)) stored = await enter();
  await stop();
  withState((db) => {
    const insert = db.prepare("INSERT INTO plugin_state_entries (plugin_id, namespace, entry_key, value_json, created_at) VALUES ('telegram','telegram.thread-bindings',?,?,?)");
    const now = Date.now();
    db.exec("BEGIN");
    for (let i = count(); i < 5000; i++) {
      const conversationId = `9${100000 + i}`;
      insert.run(createHash("sha256").update(`default\0${conversationId}`).digest("hex").slice(0, 32), JSON.stringify({ accountId: "default", conversationId, targetKind: "session", targetSessionKey: `agent:main:other-${i}`, boundAt: now, lastActivityAt: now, idleTimeoutMs: 0, maxAgeMs: 0 }), now + 3_600_000);
    }
    db.exec("COMMIT");
  });
  await connect();
  note(count() === 5000 && route().includes(stored), "the store holds its maximum of 5,000 routes, and the private route is the oldest");
  const extra = await ask("/proofroute", /^Ordinary route/);
  note(/refused: .*5000-row limit/.test(extra), "an ordinary route for another chat is refused, and the reply says the limit is reached");
  note(count() === 5000 && route().includes(stored), "the private route is still stored");
  await stop();
  await connect();
  note((await message()).key === stored, "after a restart: a DM message is stored in the same private session");
  note(/^This session is private/.test(await ask("/private status", /^This session is (not )?private/)), "after a restart: status still says private");
  await stop();
  if (steps.some((step) => !step.ok)) throw new Error("some steps failed");
} catch (error) {
  failed = error;
  console.error(error);
  if (!live) console.error(logged().slice(-5000));
} finally {
  fs.writeFileSync(path.join(root, "results.json"), JSON.stringify({ steps }, null, 1));
  if (gateway && gateway.exitCode === null) gateway.kill("SIGKILL");
  mock.kill();
  server?.close();
  server?.closeAllConnections();
}
process.exitCode = failed ? 1 : 0;
