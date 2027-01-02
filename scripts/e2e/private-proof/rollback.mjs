import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const [candidate, older, root] = process.argv.slice(2).map((p) => path.resolve(p));
const [GW, MOCK, BOT] = [18895, 18893, 18894];
const PRIVATE = "zanzibarprivatefact";
const NORMAL = "kilimanjaronormalfact";
fs.rmSync(root, { recursive: true, force: true });
const state = path.join(root, "state");
const ws = path.join(root, "ws");
for (const dir of [state, ws]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const env = {
  ...process.env,
  HOME: path.join(root, "home"),
  OPENCLAW_STATE_DIR: state,
  OPENCLAW_CONFIG_PATH: path.join(state, "openclaw.json"),
  OPENAI_API_KEY: "mock-not-a-secret",
  OPENCLAW_DISABLE_BONJOUR: "1",
  OPENCLAW_NO_AUTO_UPDATE: "1",
};
fs.mkdirSync(env.HOME);
for (const key of ["ANTHROPIC_API_KEY", "CODEX_HOME", "NODE_OPTIONS"]) delete env[key];
const config = {
  gateway: { mode: "local", port: GW, bind: "loopback", auth: { mode: "token", token: "proof" }, controlUi: { enabled: false } },
  session: { dmScope: "per-channel-peer" },
  commands: { ownerAllowFrom: ["telegram:424242", "424242"] },
  messages: { visibleReplies: "automatic" },
  memory: { search: { provider: "none", experimental: { sessionMemory: true }, sources: ["memory", "sessions"] } },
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
  channels: { telegram: { enabled: true, botToken: "777:proof", apiRoot: `http://127.0.0.1:${BOT}`, dmPolicy: "allowlist", allowFrom: ["424242"] } },
};
fs.writeFileSync(env.OPENCLAW_CONFIG_PATH, JSON.stringify(config, null, 1), { mode: 0o600 });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, check, ms = 120_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) {
    const value = await Promise.resolve().then(check).catch(() => undefined);
    if (value) return value;
  }
  throw new Error(`timed out: ${what}`);
};

const queue = [];
const sent = [];
let update = 1;
let message = 1;
const bot = http.createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  let p = {};
  try { p = JSON.parse(body); } catch {}
  const reply = (result) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ ok: true, result })); };
  const method = new URL(req.url, "http://x").pathname.split("/").pop();
  if (method === "getMe") return reply({ id: 777, is_bot: true, first_name: "Proof", username: "proof_bot", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false });
  if (method === "getUpdates") {
    while (queue.length && queue[0].update_id < (p.offset ?? 0)) queue.shift();
    if (!queue.length) await sleep(400);
    return reply([...queue]);
  }
  if (/^send|^editMessageText/.test(method) && p.text) sent.push(p.text);
  if (/^sendMessage$|^editMessageText$/.test(method)) return reply({ message_id: 10_000 + message++, date: 1, chat: { id: 424242, type: "private" }, text: p.text ?? "" });
  if (method === "getWebhookInfo") return reply({ url: "", has_custom_certificate: false, pending_update_count: 0 });
  if (method === "getMyCommands") return reply([]);
  reply(true);
}).listen(BOT, "127.0.0.1");
const say = async (text) => {
  const before = sent.length;
  queue.push({ update_id: update++, message: { message_id: message++, date: Math.floor(Date.now() / 1000), chat: { id: 424242, type: "private", first_name: "T" }, from: { id: 424242, is_bot: false, first_name: "T" }, text, ...(text.startsWith("/") ? { entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0].length }] } : {}) } });
  await until(`reply to ${text}`, () => sent.length > before);
  await sleep(2500);
  console.log(`  > ${text}\n  < ${sent[before].slice(0, 110)}`);
};
const mock = spawn(process.execPath, ["scripts/e2e/mock-openai-server.mjs"], { env: { ...process.env, MOCK_PORT: String(MOCK) }, stdio: "ignore" });

let gateway;
const start = async (entry, label) => {
  const log = fs.openSync(path.join(root, `gateway-${label}.log`), "a");
  gateway = spawn(process.execPath, [entry, "gateway"], { env, cwd: root, stdio: ["ignore", log, log] });
  await until(`Gateway ${label}`, async () => {
    if (gateway.exitCode !== null) return "exited";
    return (await fetch(`http://127.0.0.1:${GW}/readyz`)).ok;
  });
  if (gateway.exitCode !== null) throw new Error(`Gateway ${label} exited with ${gateway.exitCode}`);
};
const stop = async () => {
  const exited = new Promise((r) => gateway.once("exit", r));
  gateway.kill("SIGTERM");
  await exited;
};
const cli = (entry, ...args) => execFileSync(process.execPath, [entry, ...args], { env, cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 26 });
const json = (text) => JSON.parse(text.slice(text.search(/[[{]/)));
const db = () => new DatabaseSync(path.join(state, "agents/main/agent/openclaw-agent.sqlite"), { readOnly: true });
const read = (sql, ...args) => { const d = db(); try { return d.prepare(sql).all(...args); } finally { d.close(); } };
const indexed = (word) => read("SELECT count(*) n FROM memory_index_chunks WHERE source='sessions' AND instr(text, ?) > 0", word)[0].n;
const transcripts = (word) => read("SELECT count(DISTINCT session_id) n FROM transcript_events WHERE instr(coalesce(event_json,''), ?) > 0", word)[0].n;
const results = [];
const measure = (step, entry) => {
  cli(entry, "memory", "index", "--force");
  const row = { step, privateInMemoryIndex: indexed(PRIVATE), normalInMemoryIndex: indexed(NORMAL), privateTranscripts: transcripts(PRIVATE) };
  results.push(row);
  console.log(JSON.stringify(row));
  return row;
};
const check = (ok, what) => { if (!ok) throw new Error(`FAILED: ${what}`); console.log(`ok: ${what}`); };

let failed;
try {
  const versions = [candidate, older].map((entry) => cli(entry, "--version").trim());
  console.log(`branch build: ${versions[0]}\nolder release: ${versions[1]}`);
  await start(candidate, "branch");
  await say(`Please note the word ${NORMAL}.`);
  await say("/private on");
  await say(`Please note the word ${PRIVATE}.`);
  await say("/new");
  await say(`Please note the word ${PRIVATE} again.`);
  await say("And one more message.");
  const listed = () => json(cli(candidate, "sessions", "--all-agents", "--limit", "all", "--json")).sessions;
  const parent = listed().find((s) => s.key.includes(":private:"));
  const users = read("SELECT event_json FROM transcript_events WHERE session_id = ? AND message_role = 'user' ORDER BY seq", parent.sessionId).map((r) => JSON.parse(r.event_json));
  cli(candidate, "gateway", "call", "sessions.fork", "--token", "proof", "--params", JSON.stringify({ sessionKey: parent.key, entryId: users.at(-1).id }));
  await stop();
  const live = path.join(root, "still-private");
  execFileSync("cp", ["-Rp", state, live]);
  await start(candidate, "branch-off");
  await say("/private off");
  const marked = listed().filter((s) => s.privateSession === true);
  check(marked.length === 2, "`openclaw sessions --json` marks the private session and its fork");
  check(marked.some((s) => !s.key.includes(":private:")), "the fork has an ordinary key, so only the mark finds it");
  await stop();
  let row = measure("branch build, private sessions stored", candidate);
  check(row.privateInMemoryIndex === 0 && row.normalInMemoryIndex > 0 && row.privateTranscripts === 2, "the branch build indexes the normal session and neither private one");
  const headers = marked.map((s) => JSON.parse(read("SELECT event_json FROM transcript_events WHERE session_id = ? AND seq = 0", s.sessionId)[0].event_json));
  check(headers.every((h) => h.type === "session" && h.sessionKey === "dreaming-narrative-private-session"), "both private transcripts start with the mark that older releases skip");
  const snapshot = path.join(root, "snapshot");
  execFileSync("cp", ["-Rp", state, snapshot]);

  await start(older, "older-unprepared");
  await stop();
  row = measure("older release, private sessions NOT deleted first", older);
  check(row.normalInMemoryIndex > 0, "the older release opens the database and indexes the normal session");
  check(row.privateTranscripts === 2, "both private transcripts are still in the database");
  check(row.privateInMemoryIndex === 0, "the older release indexes no private transcript even though none was deleted");

  await start(older, "older-deleting");
  for (const s of marked) cli(older, "sessions", "delete", s.key, "--yes");
  await stop();
  cli(older, "sessions", "cleanup", "--all-agents", "--enforce");
  await start(older, "older-deleted");
  await stop();
  row = measure("older release, both private sessions deleted and cleaned up there", older);
  const archives = fs.readdirSync(state, { recursive: true }).map(String).filter((f) => f.includes(".jsonl.") && marked.some((s) => f.includes(s.sessionId)));
  row.privateArchiveFiles = archives.length;
  console.log(`archive files left by the older release: ${archives.length}`);
  check(row.privateTranscripts === 0 && archives.length >= 2, "the older release deleted both private sessions and archived their transcripts");
  check(row.privateInMemoryIndex === 0, "the older release indexes neither archive");
  check(row.normalInMemoryIndex > 0, "the normal session is still indexed");

  fs.rmSync(state, { recursive: true });
  execFileSync("cp", ["-Rp", live, state]);
  await start(older, "older-still-private");
  await say(`Please note the word ${PRIVATE} on the older release.`);
  await stop();
  row = measure("older release, DM still in private mode, message sent there", older);
  const late = read("SELECT DISTINCT w.session_key k FROM transcript_events e JOIN session_windows w USING (session_id) WHERE instr(coalesce(e.event_json,''), 'on the older release') > 0").map((r) => r.k);
  console.log(`the older release put that message in: ${late.map((k) => k.replace(/[0-9a-f-]{36}/g, "<id>")).join(", ")}`);
  check(row.privateInMemoryIndex === 0, "the older release still indexes no private transcript");

  await start(older, "older-new");
  await say("/new");
  await say(`Please note the word ${PRIVATE} after a reset on the older release.`);
  for (const key of late) cli(older, "sessions", "delete", key, "--yes");
  await stop();
  cli(older, "sessions", "cleanup", "--all-agents", "--enforce");
  row = measure("older release, after /new in that DM, private session then deleted there", older);
  check(row.privateInMemoryIndex === 0, "the older release indexes no archive of a private session that it also wrote to and reset");

  fs.rmSync(state, { recursive: true });
  execFileSync("cp", ["-Rp", snapshot, state]);
  await start(candidate, "branch-delete");
  for (const s of marked) cli(candidate, "sessions", "delete", s.key, "--yes");
  check(listed().every((s) => !s.privateSession), "both private sessions are deleted with `openclaw sessions delete`");
  await stop();
  await start(older, "older-prepared");
  await say("Hello from the older release.");
  await stop();
  row = measure("older release, documented procedure followed", older);
  check(row.privateInMemoryIndex === 0 && row.privateTranscripts === 0, "the older release finds no private transcript and indexes none");
  check(row.normalInMemoryIndex > 0, "the normal session still works on the older release");
  fs.writeFileSync(path.join(root, "results.json"), JSON.stringify({ versions, results }, null, 1));
} catch (error) {
  failed = error;
  console.error(error.stderr || error);
  for (const f of fs.readdirSync(root).filter((n) => n.endsWith(".log"))) console.error(`--- ${f}\n${fs.readFileSync(path.join(root, f), "utf8").slice(-2500)}`);
} finally {
  if (gateway && gateway.exitCode === null) gateway.kill("SIGKILL");
  mock.kill();
  bot.close();
  bot.closeAllConnections();
}
process.exitCode = failed ? 1 : 0;
