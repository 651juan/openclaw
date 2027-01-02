import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import {
  isPrivateSessionHiddenFrom,
  type PrivateLineageEntry,
} from "../../config/sessions/private-session.js";
import { resolveSqliteSessionKey } from "../../config/sessions/session-accessor.sqlite-scope-helpers.js";
import { readSessionEntriesFromStoreInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { resolveExistingAgentSessionStoreTargetsAsync } from "../../config/sessions/targets-runtime.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";

async function readAgentLineageEntries(
  cfg: OpenClawConfig,
  agentId: string,
  sessionKeys: readonly string[],
): Promise<Map<string, PrivateLineageEntry>> {
  const entries = new Map<string, PrivateLineageEntry>();
  const readStore = async (storePath: string, storeAgentId: string) => {
    const missing = sessionKeys.filter((key) => !entries.has(key));
    const read = await readSessionEntriesFromStoreInWorker({
      agentId: storeAgentId,
      storePath,
      sessionKeys: missing,
      projection: "sharing",
      snapshotFields: [],
    });
    const stored = new Map(read.entries.map(({ sessionKey, entry }) => [sessionKey, entry]));
    for (const key of missing) {
      const entry = stored.get(resolveSqliteSessionKey(key, storeAgentId));
      if (entry) {
        entries.set(key, entry);
      }
    }
  };
  const configured = resolveSessionStorePathCore(cfg.session?.store, { agentId });
  await readStore(configured, agentId);
  if (sessionKeys.every((key) => entries.has(key))) {
    return entries;
  }
  for (const target of await resolveExistingAgentSessionStoreTargetsAsync(cfg, agentId)) {
    if (target.storePath !== configured) {
      await readStore(target.storePath, target.agentId);
    }
  }
  return entries;
}

export async function isPrivateSessionHiddenFromRequester(params: {
  cfg: OpenClawConfig;
  targetKey: string;
  requesterKey: string;
  fallbackAgentId?: string;
  targetEntry?: PrivateLineageEntry;
}): Promise<boolean> {
  const { cfg, targetKey, targetEntry, fallbackAgentId } = params;
  const reads = new Map<string, Promise<PrivateLineageEntry | undefined>>();
  const readEntry = (sessionKey: string) => {
    if (sessionKey === targetKey && targetEntry) {
      return Promise.resolve(targetEntry);
    }
    let read = reads.get(sessionKey);
    if (!read) {
      const agentId = parseAgentSessionKey(sessionKey)?.agentId ?? fallbackAgentId;
      read = agentId
        ? readAgentLineageEntries(cfg, agentId, [sessionKey]).then((rows) => rows.get(sessionKey))
        : Promise.resolve(undefined);
      reads.set(sessionKey, read);
    }
    return read;
  };
  return await isPrivateSessionHiddenFrom({
    targetKey,
    requesterKey: params.requesterKey,
    readEntry,
  });
}

export async function readPrivateLineageEntries(
  cfg: OpenClawConfig,
  sessionKeys: readonly string[],
  fallbackAgentId: string,
): Promise<Map<string, PrivateLineageEntry>> {
  const keysByAgent = new Map<string, string[]>();
  for (const sessionKey of sessionKeys) {
    const agentId = parseAgentSessionKey(sessionKey)?.agentId ?? fallbackAgentId;
    keysByAgent.set(agentId, [...(keysByAgent.get(agentId) ?? []), sessionKey]);
  }
  const entries = new Map<string, PrivateLineageEntry>();
  await Promise.all(
    [...keysByAgent].map(async ([agentId, keys]) => {
      for (const [sessionKey, entry] of await readAgentLineageEntries(cfg, agentId, keys)) {
        entries.set(sessionKey, entry);
      }
    }),
  );
  return entries;
}

export async function readSessionPrivateFact(
  cfg: OpenClawConfig,
  sessionKey: string | undefined,
  fallbackAgentId?: string,
): Promise<boolean> {
  const agentId = sessionKey
    ? (parseAgentSessionKey(sessionKey)?.agentId ?? fallbackAgentId)
    : undefined;
  if (!sessionKey || !agentId) {
    return false;
  }
  const entries = await readAgentLineageEntries(cfg, agentId, [sessionKey]);
  return entries.get(sessionKey)?.privateSession === true;
}
