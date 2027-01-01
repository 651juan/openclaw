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
  DISCORD_API_URL: `http://127.0.0.1:${API}/api/v10`,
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
const start = async () => {
  const log = fs.openSync(path.join(root, "gateway.log"), "a");
  gateway = spawn(process.execPath, [entry, "gateway"], { env, cwd: root, stdio: ["ignore", log, log] });
  await until("Gateway", async () => {
    if (gateway.exitCode !== null) return "exited";
    return (await fetch(`http://127.0.0.1:${GW}/readyz`)).ok;
  });
  if (gateway.exitCode !== null) throw new Error(`Gateway exited with ${gateway.exitCode}`);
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
const mock = spawn(process.execPath, ["scripts/e2e/mock-openai-server.mjs"], { env: { ...process.env, MOCK_PORT: String(MOCK) }, stdio: "ignore" });
try {
  await start();
  const replies = {};
  replies.before = await slash("status");
  replies.on = await slash("on");
  replies.statusOn = await slash("status");
  await say(WORDS.first);
  const first = holder(WORDS.first);
  check(first?.privateSession === true, "after native /private on, a DM message is stored in a private session");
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
