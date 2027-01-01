import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
const dir = process.argv[2];
const read = (name) => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
const H = 3_600_000;
const deadlines = new Map();
for (const stage of [1, 2]) {
  for (const row of read(`load${stage}.json`)) {
    if (!row.when) { console.log(`   reply: ${String(row.reply).slice(0, 90)}`); continue; }
    const timed = row.target.endsWith(":timed");
    const key = `${row.channel} ${row.target}`;
    const isPrivate = row.when === "private";
    const deadline = row.maxAgeMs ? row.boundAt + row.maxAgeMs : null;
    if (stage === 1 && row.when === "loaded") deadlines.set(key, deadline);
    const shift = isPrivate || !timed ? null : deadline - deadlines.get(key);
    console.log(JSON.stringify({ load: stage, step: row.when, channel: row.channel, target: row.target, idleHours: row.idleTimeoutMs / H, maxAgeHours: Number((row.maxAgeMs / H).toFixed(3)), maxAgeDeadlineShiftMs: shift, expires: row.expiresAt !== null }));
    if (isPrivate || !timed) {
      assert.deepEqual([row.idleTimeoutMs, row.maxAgeMs, row.expiresAt], [0, 0, null]);
    } else {
      assert.equal(row.idleTimeoutMs, 72 * H);
      assert.ok(Math.abs(shift) < 1000);
    }
  }
}
assert.equal(deadlines.size, 6);
console.log("ok: all six bindings keep their effective lifetimes on both loads and across /private on and off");
