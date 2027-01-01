import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { discordPlugin } from "../../extensions/discord/src/channel.js";
import { createThreadBindingManager } from "../../extensions/discord/src/monitor/thread-bindings.manager.js";
import { setDiscordRuntime } from "../../extensions/discord/src/runtime.js";
import { matrixPlugin } from "../../extensions/matrix/src/channel.js";
import { createMatrixThreadBindingManager } from "../../extensions/matrix/src/matrix/thread-bindings.js";
import { setMatrixRuntime } from "../../extensions/matrix/src/runtime.js";
import { telegramPlugin } from "../../extensions/telegram/src/channel.js";
import { setTelegramRuntime } from "../../extensions/telegram/src/runtime.js";
import { createTelegramThreadBindingManager } from "../../extensions/telegram/src/thread-bindings.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { loadSessionEntry } from "../config/sessions/session-accessor.js";
import { getSessionBindingService } from "../infra/outbound/session-binding-service.js";
import { createPluginRuntimeMock } from "../plugin-sdk/channel-test-helpers.js";
import { createPluginStateKeyedStoreV2ForTests } from "../plugin-sdk/plugin-state-test-runtime.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { createTestRegistry } from "../test-utils/channel-plugins.js";
import { handlePrivateCommand } from "./reply/commands-private.js";
import { buildCommandTestParams } from "./reply/commands.test-harness.js";

const stateDir = process.env.PROOF_STATE_DIR!;
const stage = process.env.PROOF_STAGE!;

it("loads upgraded bindings", async () => {
  process.env.OPENCLAW_STATE_DIR = stateDir;
  const cfg: any = {
    session: { dmScope: "per-channel-peer" },
    agents: { defaults: { workspace: path.join(stateDir, "ws") } },
    channels: {
      telegram: { botToken: "t" },
      discord: { token: "t" },
      matrix: { homeserver: "https://matrix-qa.test", userId: "@bot:matrix-qa.test", accessToken: "proof-token" },
    },
  };
  setRuntimeConfigSnapshot(cfg);
  const runtime = (id: string) => {
    const value: any = createPluginRuntimeMock();
    value.state.openKeyedStoreV2 = (options: any) =>
      createPluginStateKeyedStoreV2ForTests(id, options, { assertCurrent() {} });
    value.state.resolveStateDir = () => stateDir;
    return value;
  };
  setTelegramRuntime(runtime("telegram"));
  setDiscordRuntime(runtime("discord"));
  setMatrixRuntime(runtime("matrix"));
  setActivePluginRegistry(
    createTestRegistry(
      [telegramPlugin, discordPlugin, matrixPlugin].map((plugin: any) => ({ pluginId: plugin.id, source: "test", plugin })),
    ),
  );
  const DAY = 24 * 3600_000;
  const defaults = { idleTimeoutMs: DAY, maxAgeMs: 0, enableSweeper: false };
  const managers: any[] = [
    await createTelegramThreadBindingManager({ cfg, accountId: "default", persist: true, ...defaults } as any),
    await createThreadBindingManager({ cfg, accountId: "default", persist: true, ...defaults } as any),
    await createMatrixThreadBindingManager({
      cfg, accountId: "default", client: {} as any, ...defaults,
      auth: { accountId: "default", homeserver: "https://matrix-qa.test", userId: "@bot:matrix-qa.test", accessToken: "proof-token" } as any,
    }),
  ];
  const service = getSessionBindingService();
  const conversations = [
    ...[1, 2].map((n) => ({ channel: "telegram", accountId: "default", conversationId: `90000000${n}`, to: `telegram:90000000${n}`, from: `90000000${n}` })),
    ...[1, 2].map((n) => ({ channel: "discord", accountId: "default", conversationId: `user:90000000000000000${n}`, to: `user:90000000000000000${n}`, from: `90000000000000000${n}` })),
    ...["timed", "pinned"].map((n) => ({ channel: "matrix", accountId: "default", conversationId: `!proof-${n}:matrix-qa.test`, to: `room:!proof-${n}:matrix-qa.test`, from: "@peer:matrix-qa.test" })),
  ];
  const out: any[] = [];
  const show = async (c: (typeof conversations)[number], when: string) => {
    const { to: _to, from: _from, ...ref } = c;
    const b = await service.resolveByConversationAsync(ref);
    const row = {
      when, channel: c.channel,
      target: b?.targetSessionKey.replace(/private:.*/, "private:<id>"),
      idleTimeoutMs: b?.metadata?.idleTimeoutMs, maxAgeMs: b?.metadata?.maxAgeMs,
      expiresInMs: b?.expiresAt === undefined ? null : b.expiresAt - b.boundAt,
      boundAt: b?.boundAt, expiresAt: b?.expiresAt ?? null,
    };
    out.push(row);
    return b;
  };
  for (const c of conversations) {
    await show(c, "loaded");
    if (stage !== "1") continue;
    const command = async (body: string, sessionKey: string) => {
      const params = buildCommandTestParams(body, cfg, {
        Provider: c.channel, Surface: c.channel, ChatType: "direct", OriginatingChannel: c.channel,
        OriginatingTo: c.to, SenderId: c.from, From: c.to, To: c.to, AccountId: "default",
        NativeDirectUserId: c.from, SessionKey: sessionKey, commandText: body, rawText: body,
      } as any);
      params.sessionKey = sessionKey;
      const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
      params.sessionEntry = loadSessionEntry({ storePath, sessionKey }) as any;
      return (await handlePrivateCommand(params, true))?.reply?.text;
    };
    const before = await service.resolveByConversationAsync(c);
    out.push({ reply: await command("/private on", before?.targetSessionKey ?? "agent:main:none") });
    const mid = await show(c, "private");
    out.push({ reply: await command("/private off", mid!.targetSessionKey) });
    await show(c, "returned");
  }
  for (const m of managers) await m.stop();
  fs.writeFileSync(process.env.PROOF_OUT!, JSON.stringify(out, null, 1));
  expect(out.length).toBeGreaterThan(0);
}, 120_000);
