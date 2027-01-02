import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const [entry, root, liveConfig] = process.argv.slice(2).map((p) => path.resolve(p));
const [GW, MOCK, API] = [18985, 18983, 18984];
fs.rmSync(root, { recursive: true, force: true });
const state = path.join(root, "state");
const ws = path.join(root, "ws");
for (const dir of [state, ws]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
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
  .filter(({ event }) => event.type === "message" && event.message.role === "user" && !/"\/(private|new|status|start)\b/.test(JSON.stringify(event.message.content)));
const replies = () => logged() && fs.existsSync(env.PROOF_SENT) ? fs.readFileSync(env.PROOF_SENT, "utf8").trim().split("\n").map((l) => JSON.parse(l).text) : [];
const CONNECTED = "polling ingress started";

const steps = [];
const note = (ok, what) => { steps.push({ ok: Boolean(ok), what }); console.log(`${ok ? "ok" : "NOT OK"}: ${what}`); };
let failed;
const mock = spawn(process.execPath, ["scripts/e2e/mock-openai-server.mjs"], { env: { ...process.env, MOCK_PORT: String(MOCK) }, stdio: "ignore" });
try {
  await start();
  await until("Telegram connection", () => logged().includes(CONNECTED));
  console.log("READY: send /private on, then one message");
  say("/private on");
  const stored = await until("private route", () => route().find((key) => key.includes(":private:")));
  await until("reply to /private on", () => replies().some((t) => t.startsWith("Started a private session")));
  say("First message.");
  const first = await until("first message", () => messages().find((m) => m.key === stored));
  note(first, "/private on stores the route, and a DM message is stored in the private session");
  await sleep(4000);
  const seen = new Set(messages().map((m) => m.id));

  await stop();
  const from = logged().length;
  fs.writeFileSync(env.PROOF_FAULT_FILE, "read telegram");
  await start();
  await until("Telegram start result", () => logged(from).includes(CONNECTED) || /auto-restart attempt 1/.test(logged(from)));
  const early = logged(from);
  note(fs.existsSync(`${env.PROOF_FAULT_FILE}.fired`), "one read of the saved routes failed while Telegram started");
  note(!early.includes(CONNECTED) && /channel exited: .*can't read its saved conversation routes/.test(early), "failed read at startup: Telegram doesn't connect yet, and the Gateway logs why");
  await until("Telegram connection", () => logged(from).includes(CONNECTED));
  note(/auto-restart attempt 1\//.test(logged(from)) && !/auto-restart attempt 2\//.test(logged(from)), "the first automatic retry connects Telegram, with no manual step");

  console.log("READY: send one message, then /private status");
  say("Second message.");
  const second = await until("second message", () => messages().find((m) => !seen.has(m.id)));
  const flag = JSON.parse(query("agents/main/agent/openclaw-agent.sqlite", "SELECT entry_json j FROM session_nodes WHERE session_key = ?", second.key)[0]?.j ?? "{}").privateSession === true;
  note(second.key === stored && flag && route()[0] === stored, "after the failed read: the first DM message is stored in the same private session");
  const count = replies().length;
  say("/private status");
  const status = await until("reply to /private status", () => replies().slice(live ? 0 : count).findLast((t) => /^This session is (not )?private/.test(t)));
  note(status.startsWith("This session is private"), "after the failed read: status still says private");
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
