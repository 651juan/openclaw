import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
const [mode, label] = process.argv.slice(2);
const out = process.env.OPENCLAW_UPGRADE_SURVIVOR_ARTIFACT_ROOT ?? "/tmp/openclaw-upgrade-survivor-artifacts";
const stateDir = process.env.OPENCLAW_STATE_DIR;
const sha = (v) => createHash("sha256").update(v).digest("hex");
const mainPath = path.join(stateDir, "state", "openclaw.sqlite");
const matrixPath = path.join(stateDir, "matrix", "accounts", "default", "matrix-qa.test__bot_matrix-qa.test", sha("proof-token").slice(0, 16), "state", "openclaw.sqlite");
const open = (file) => { const db = new DatabaseSync(file); db.exec("PRAGMA busy_timeout=10000"); return db; };
const H = 3600_000;
const now = Date.now();
const NS = "namespace IN ('telegram.thread-bindings','thread-bindings')";
if (mode === "seed") {
  const main = open(mainPath);
  fs.mkdirSync(path.dirname(matrixPath), { recursive: true, mode: 0o700 });
  main.exec(`VACUUM INTO '${matrixPath}'`);
  fs.chmodSync(matrixPath, 0o600);
  const matrix = open(matrixPath);
  const put = (db, ...row) => db.prepare("INSERT INTO plugin_state_entries (plugin_id, namespace, entry_key, value_json, created_at, expires_at) VALUES (?, ?, ?, ?, ?, NULL)").run(...row, now);
  [["timed", { idleTimeoutMs: 72 * H, maxAgeMs: 240 * H }], ["pinned", { idleTimeoutMs: 0, maxAgeMs: 0 }]].forEach(([name, lifetime], i) => {
    const base = { accountId: "default", targetKind: "session", targetSessionKey: `agent:main:proof:${name}`, agentId: "main", boundBy: "proof", boundAt: now, lastActivityAt: now, ...lifetime, metadata: { idleTimeoutMs: 1000, maxAgeMs: 2000, boundBy: "proof" } };
    const tg = `90000000${i + 1}`, dc = `user:90000000000000000${i + 1}`, mx = `!proof-${name}:matrix-qa.test`;
    put(main, "telegram", "telegram.thread-bindings", sha(`default\0${tg}`).slice(0, 32), JSON.stringify({ ...base, conversationId: tg }));
    put(main, "discord", "thread-bindings", `default:${dc}`, JSON.stringify({ ...base, channelId: dc, threadId: dc }));
    put(matrix, "matrix", "thread-bindings", `default:${sha(`default\0\0${mx}`)}`, JSON.stringify({ ...base, conversationId: mx }));
  });
  main.close();
  matrix.close();
}
const found = [];
for (const [name, file] of [["main", mainPath], ["matrix", matrixPath]]) {
  const db = open(file);
  const version = db.prepare("PRAGMA user_version").get().user_version;
  for (const r of db.prepare(`SELECT plugin_id, value_json FROM plugin_state_entries WHERE ${NS} ORDER BY plugin_id, entry_key`).all()) {
    const v = JSON.parse(r.value_json);
    found.push({ db: name, schema: version, channel: r.plugin_id, target: v.targetSessionKey, idleTimeoutMs: v.idleTimeoutMs, maxAgeMs: v.maxAgeMs, boundAt: v.boundAt, metadataCopy: { idleTimeoutMs: v.metadata?.idleTimeoutMs, maxAgeMs: v.metadata?.maxAgeMs } });
  }
  const copy = path.join(out, `state-${label}-${name}.sqlite`);
  fs.rmSync(copy, { force: true });
  db.exec(`VACUUM INTO '${copy}'`);
  db.close();
}
fs.writeFileSync(path.join(out, `bindings-${label}.json`), JSON.stringify(found, null, 1));
console.log(`binding proof ${label}: ${found.length} rows`);
if (found.length !== 6) throw new Error(`expected 6 bindings at ${label}, found ${found.length}`);
