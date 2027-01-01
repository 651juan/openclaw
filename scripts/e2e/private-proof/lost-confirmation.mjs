import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import v8 from "node:v8";
import wt, { isMainThread } from "node:worker_threads";
import { syncBuiltinESMExports } from "node:module";
const flag = process.env.PROOF_FAULT_FILE;
const dbPath = process.env.PROOF_DB;
const target = () => {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare("SELECT json_extract(value_json,'$.targetSessionKey') t FROM plugin_state_entries WHERE plugin_id='discord' AND namespace='thread-bindings'").get()?.t ?? "";
  } finally { db.close(); }
};
if (isMainThread && flag) {
  const Real = wt.Worker;
  wt.Worker = class extends Real {
    postMessage(message, ...rest) {
      if (fs.existsSync(flag)) {
        if (fs.readFileSync(flag, "utf8").trim() === "read") {
          const sent = Buffer.concat(Object.values(message ?? {}).map((v) => ArrayBuffer.isView(v) ? Buffer.from(v.buffer, v.byteOffset, v.byteLength) : Buffer.from(typeof v === "string" ? v : "")));
          if (sent.includes("thread-bindings") && sent.includes("discord")) {
            fs.renameSync(flag, `${flag}.fired`);
            this.terminate();
            return;
          }
        } else {
          try { if (v8.serialize(message).includes("thread-bindings")) this.proofWrite = true; } catch { this.proofWrite = true; }
        }
      }
      return super.postMessage(message, ...rest);
    }
    emit(event, ...args) {
      if (event === "message" && this.proofWrite && fs.existsSync(flag)) {
        const want = fs.readFileSync(flag, "utf8").trim();
        let hit = false;
        try { hit = want === "exit" ? !target().includes(":private:") : target().includes(":private:"); } catch {}
        if (hit) {
          fs.renameSync(flag, `${flag}.fired`);
          this.terminate();
          return true;
        }
      }
      return super.emit(event, ...args);
    }
  };
  syncBuiltinESMExports();
}
