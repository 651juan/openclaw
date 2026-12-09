import type { resolveGatewayScopedTools } from "./tool-resolution.js";

type GatewayScopedToolParams = Parameters<typeof resolveGatewayScopedTools>[0];

export function buildGatewayCommonToolOptions<Locals extends object>(
  params: GatewayScopedToolParams,
  locals: Locals,
) {
  return {
    ...locals,
    requesterOrigin: params.requesterOrigin,
    operatorProfileId: params.operatorProfileId,
    conversationId: params.conversationId,
    chatType: params.chatType,
    runId: params.runId,
    inboundEventKind: params.inboundEventKind,
    taskSuggestionDeliveryMode: params.taskSuggestionDeliveryMode,
    currentMessageId: params.currentMessageId,
    currentConversationOrigin: params.currentConversationOrigin,
    currentInboundAudio: params.currentInboundAudio,
    sessionId: params.sessionId,
    requireExplicitMessageTarget: params.requireExplicitMessageTarget,
    gitContributorProfileId: params.gitContributorProfileId,
    config: params.cfg,
    sessionConfigSource: "runtime" as const,
    modelProvider: params.modelProvider,
    modelId: params.modelId,
    webSearchModelSelection: params.webSearchModelSelection,
    modelHasVision: params.modelHasVision,
    requesterModel: params.requesterModel,
    pairedNodeComputerUse: params.pairedNodeComputerUse,
    clientCaps: params.clientCaps,
    gatewayUiCommandTarget: params.gatewayUiCommandTarget,
    // Transport dispatchers own hooks for both tool factories.
    wrapBeforeToolCallHook: false,
    agentAccountId: params.accountId,
  };
}
