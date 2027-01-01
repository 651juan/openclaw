import { spawn, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const [entry, root] = process.argv.slice(2).map((p) => path.resolve(p));
const { WebSocketServer } = createRequire(path.resolve("package.json"))("ws");
const [GW, MOCK, API] = [18985, 18983, 18984];
const [BOT, USER, DM, TEAM, APP] = ["U0PROOFBOT", "U0TESTER", "D0PROOF", "T0PROOF", "A0PROOF"];
const WORDS = { first: "zanzibarfirst", second: "zanzibarsecond", after: "kilimanjaroafter", last: "kilimanjarolast" };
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
  SLACK_API_URL: `http://127.0.0.1:${API}/api/`,
};
for (const key of ["ANTHROPIC_API_KEY", "CODEX_HOME", "NODE_OPTIONS", "SLACK_BOT_TOKEN", "SLACK_APP_TOKEN"]) delete env[key];
fs.writeFileSync(env.OPENCLAW_CONFIG_PATH, JSON.stringify({
  gateway: { mode: "local", port: GW, bind: "loopback", auth: { mode: "token", token: "proof" }, controlUi: { enabled: false } },
  session: { dmScope: "per-channel-peer" },
  commands: { ownerAllowFrom: [`slack:${USER}`, USER], native: true },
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
  channels: { slack: { enabled: true, mode: "socket", botToken: ["xoxb", "proof"].join("-"), appToken: ["xapp", "1", APP, "1", "proof"].join("-"), dmPolicy: "allowlist", allowFrom: [USER], commands: { native: true }, streaming: { mode: "off" } } },
}, null, 1), { mode: 0o600 });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, check, ms = 120_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) {
    const value = await Promise.resolve().then(check).catch(() => undefined);
    if (value) return value;
  }
  throw new Error(`timed out: ${what}`);
};

let next = 1;
const ts = () => `${Math.floor(Date.now() / 1000)}.${String(next++).padStart(6, "0")}`;
const sent = [];
const requests = [];
const sockets = new Set();
const parse = (raw, type = "") => {
  if (type.includes("json")) return JSON.parse(raw || "{}");
  return Object.fromEntries(new URLSearchParams(raw));
};
const text = (body) => [body?.text, typeof body?.blocks === "string" ? body.blocks : JSON.stringify(body?.blocks ?? "")].filter(Boolean).join(" ").trim();
const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const url = new URL(req.url, "http://x");
  const body = { ...Object.fromEntries(url.searchParams), ...parse(Buffer.concat(chunks).toString(), req.headers["content-type"]) };
  const reply = (value) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, ...value }));
  };
  requests.push(`${req.method} ${url.pathname}`);
  if (url.pathname === "/response") { sent.push(text(body)); return reply({}); }
  const method = url.pathname.replace(/^\/api\//, "");
  if (method === "auth.test") return reply({ url: "https://proof.example/", team: "Proof", user: "proof", team_id: TEAM, user_id: BOT, bot_id: "B0PROOF", app_id: APP, is_enterprise_install: false });
  if (method === "apps.connections.open") return reply({ url: `ws://127.0.0.1:${API}/socket` });
  if (method === "conversations.info") return reply({ channel: { id: DM, is_im: true, user: USER } });
  if (method === "conversations.open") return reply({ channel: { id: DM } });
  if (method === "conversations.history" || method === "conversations.replies") return reply({ messages: [], has_more: false });
  if (method === "users.info") return reply({ user: { id: body.user, name: "tester", real_name: "Tester", team_id: TEAM, profile: { display_name: "Tester", real_name: "Tester" } } });
  if (/^chat\.(postMessage|postEphemeral|update)$/.test(method)) { sent.push(text(body)); return reply({ channel: DM, ts: body.ts ?? ts(), message: { text: body.text } }); }
  return reply({});
}).listen(API, "127.0.0.1");
const wss = new WebSocketServer({ server, path: "/socket" });
wss.on("connection", (socket) => {
  socket.on("close", () => sockets.delete(socket));
  socket.on("message", (raw) => { const ack = JSON.parse(raw.toString()); if (ack.payload?.text) sent.push(text(ack.payload)); });
  socket.send(JSON.stringify({ type: "hello", num_connections: 1, connection_info: { app_id: APP }, debug_info: { host: "proof", approximate_connection_time: 3600 } }));
  sockets.add(socket);
});
const envelope = (type, payload, accepts) => {
  const message = JSON.stringify({ type, envelope_id: randomUUID(), payload, accepts_response_payload: accepts });
  for (const socket of sockets) socket.send(message);
};

const steps = [];
const answer = async (label, send, matches) => {
  const before = sent.length;
  send();
  const found = await until(`reply to ${label}`, () => sent.slice(before).find(matches));
  await sleep(2500);
  console.log(`  > ${label}\n  < ${found.replace(/\s+/g, " ").slice(0, 150)}`);
  return found;
};
const slash = (action) => answer(`native /private ${action}`, () => envelope("slash_commands", {
  token: "proof", team_id: TEAM, team_domain: "proof", channel_id: DM, channel_name: "directmessage", user_id: USER, user_name: "tester", command: "/private", text: action, api_app_id: APP, is_enterprise_install: "false", response_url: `http://127.0.0.1:${API}/response`, trigger_id: `1.${next++}.proof`,
}, true), (s) => /private/i.test(s));
const say = (word) => {
  const at = ts();
  return answer(`message "${word}"`, () => envelope("events_api", {
    token: "proof", team_id: TEAM, api_app_id: APP, type: "event_callback", event_id: `Ev${next++}`, event_time: Math.floor(Date.now() / 1000), authorizations: [{ enterprise_id: null, team_id: TEAM, user_id: BOT, is_bot: true, is_enterprise_install: false }],
    event: { type: "message", channel: DM, channel_type: "im", user: USER, team: TEAM, text: `Please note the word ${word}.`, ts: at, event_ts: at },
  }, false), (s) => s.length > 0);
};

let gateway;
const start = async () => {
  const log = fs.openSync(path.join(root, "gateway.log"), "a");
  gateway = spawn(process.execPath, [entry, "gateway"], { env, cwd: root, stdio: ["ignore", log, log] });
  await until("Gateway", async () => {
    if (gateway.exitCode !== null) return "exited";
    return (await fetch(`http://127.0.0.1:${GW}/readyz`)).ok;
  });
  if (gateway.exitCode !== null) throw new Error(`Gateway exited with ${gateway.exitCode}`);
  await until("Slack connection", () => sockets.size);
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

let failed;
const mock = spawn(process.execPath, ["scripts/e2e/mock-openai-server.mjs"], { env: { ...process.env, MOCK_PORT: String(MOCK) }, stdio: "ignore" });
try {
  await start();
  const replies = {};
  replies.before = await slash("status");
  replies.on = await slash("on");
  replies.statusOn = await slash("status");
  await say(WORDS.first);
  const first = holder(WORDS.first);
  check(first?.privateSession === true, "after native /private on, an ordinary DM message is stored in a private session");
  check(replies.statusOn !== replies.before, "native /private status changes after native /private on");
  await stop();
  await start();
  replies.statusRestart = await slash("status");
  await say(WORDS.second);
  check(replies.statusRestart === replies.statusOn, "after a Gateway restart, native /private status gives the same answer");
  check(holder(WORDS.second)?.key === first.key, "after a Gateway restart, a DM message goes to the same private session");
  replies.off = await slash("off");
  replies.statusOff = await slash("status");
  await say(WORDS.after);
  const after = holder(WORDS.after);
  check(after && after.privateSession !== true && after.key !== first.key, "after native /private off, a DM message is stored in the ordinary DM session");
  check(replies.statusOff === replies.before, "native /private status answers as it did before /private on");
  await stop();
  await start();
  check((await slash("status")) === replies.before, "after a second restart, native /private status still says so");
  await say(WORDS.last);
  check(holder(WORDS.last)?.key === after.key, "after a second restart, a DM message goes to the same ordinary session");
  await stop();
  fs.writeFileSync(path.join(root, "results.json"), JSON.stringify({ replies, steps }, null, 1));
} catch (error) {
  failed = error;
  console.error(error.stderr || error);
  console.error(`replies so far: ${JSON.stringify(sent.slice(-6))}`);
  console.error([...new Set(requests)].join("\n"));
  const log = path.join(root, "gateway.log");
  if (fs.existsSync(log)) console.error(fs.readFileSync(log, "utf8").slice(-5000));
} finally {
  if (gateway && gateway.exitCode === null) gateway.kill("SIGKILL");
  mock.kill();
  wss.close();
  for (const socket of wss.clients) socket.terminate();
  server.close();
  server.closeAllConnections();
}
process.exitCode = failed ? 1 : 0;
