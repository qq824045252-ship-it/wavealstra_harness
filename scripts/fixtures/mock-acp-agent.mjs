import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";

// Behavior is selected per spawned process so one fixture can exercise the
// whole ExternalAgentRuntime matrix without extra files.
const behavior = process.env.MOCK_ACP_BEHAVIOR || "default";
const state = { authed: false, cancelled: false, cancelResolve: null, promptCalls: 0, closedSessions: 0 };

const capabilities = behavior === "load"
  ? { loadSession: true, sessionCapabilities: { close: {} } }
  : behavior === "neither"
    ? {}
    : { loadSession: false, sessionCapabilities: { resume: {}, close: {} } };

const authMethods = behavior === "auth"
  ? [{ id: "mock-oauth", name: "Mock OAuth", description: "fixture auth method" }]
  : [];

// Session config options (model select + boolean toggle) advertised by every
// session-open response; set_config_option validates and mutates them in place.
const configOptions = [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "mock/model-a",
    options: [
      { value: "mock/model-a", name: "Mock Model A" },
      { value: "mock/model-b", name: "Mock Model B" },
    ],
  },
  {
    id: "tier",
    name: "Tier",
    type: "select",
    currentValue: "mock/tier-x",
    // ACP spec: options is either all values or all groups — exercise the group shape.
    options: [
      {
        group: "g1",
        name: "Group One",
        options: [
          { value: "mock/tier-x", name: "Tier X" },
          { value: "mock/tier-y", name: "Tier Y" },
        ],
      },
    ],
  },
  { id: "fast", name: "Fast", type: "boolean", currentValue: false },
];

const app = acp.agent({ name: "mybuddy-mock-acp-agent" })
  .onRequest(acp.methods.agent.initialize, () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: capabilities,
    agentInfo: { name: "fixture-acp", version: process.env.MOCK_ACP_VERSION || "1.0.0" },
    authMethods,
  }))
  .onRequest(acp.methods.agent.authenticate, (ctx) => {
    if (ctx.params.methodId === "mock-oauth") state.authed = true;
    return {};
  })
  .onRequest(acp.methods.agent.session.new, () => {
    if (behavior === "auth" && !state.authed) throw new Error("Authentication required");
    return { sessionId: "mock-session-1", configOptions };
  })
  .onRequest(acp.methods.agent.session.resume, () => {
    // 模拟 SourceHarness 的锁冲突：ACP 服务把它作为 JSON-RPC 错误返回（信息保留在 message 里）。
    if (behavior === "resume-lock") {
      throw new acp.RequestError(-32603, "Workspace already has an open SourceHarness session: locked");
    }
    return { configOptions };
  })
  .onRequest(acp.methods.agent.session.load, () => ({ configOptions }))
  .onRequest(acp.methods.agent.session.close, () => {
    // 宣告了 close 能力却拒绝执行：宿主应摘掉池项冷启，而不是让本轮 run 失败。
    if (behavior === "close-fails") {
      throw new acp.RequestError(-32603, "close is rejected by this mock");
    }
    state.closedSessions += 1;
    return {};
  })
  .onRequest(acp.methods.agent.session.setConfigOption, (ctx) => {
    const { configId, value } = ctx.params;
    const option = configOptions.find((item) => item.id === configId);
    if (!option) throw new Error(`unknown config option ${configId}`);
    if (option.type === "boolean") {
      option.currentValue = ctx.params.type === "boolean" && value === true;
    } else {
      const flat = option.options.flatMap((item) => item.options ?? [item]);
      if (!flat.some((item) => item.value === value)) throw new Error(`invalid value ${value}`);
      option.currentValue = value;
    }
    return { configOptions };
  })
  .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    state.promptCalls += 1;
    const notify = (update) => ctx.client.notify(acp.methods.client.session.update, {
      sessionId: ctx.params.sessionId,
      update,
    });
    if (behavior === "crash") {
      console.error("mock-crash-signal");
      process.exit(3);
    }
    // 第一轮往 stderr 写瞬态锁告警并成功收尾，第二轮在同一常驻进程上真的崩溃：
    // 宿主的错误分类必须只看本轮的 stderr（复用进程时清零）。
    if (behavior === "noise-then-crash") {
      if (state.promptCalls === 1) {
        console.error("lock acquisition failed: stale transient warning");
        console.error("401 unauthorized: stale login banner");
        await notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "noise-run-ok" } });
        return { stopReason: "end_turn" };
      }
      console.error("mock-crash-signal");
      process.exit(3);
    }
    // close 被拒绝的场景不需要权限交互：只产出一段正文后正常收尾。
    if (behavior === "close-fails") {
      await notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "close-fail-chunk" } });
      return { stopReason: "end_turn" };
    }
    // 单轮预算用尽但完全没有输出的场景：宿主必须靠进展守卫止损，不能无限续跑。
    if (behavior === "max-turns-silent") {
      return { stopReason: "max_turn_requests" };
    }
    if (behavior === "hang" || behavior === "ignore-cancel") {
      await new Promise((resolve) => {
        if (state.cancelled) return resolve();
        state.cancelResolve = resolve;
      });
      return { stopReason: "cancelled" };
    }
    if (behavior === "slow") {
      await new Promise((resolve) => setTimeout(resolve, 700));
      return { stopReason: "end_turn" };
    }

    // 受控自动续跑：前两轮触达单轮上限（都带新文本增量），第三轮正常收尾。
    if (behavior === "auto-continue") {
      await notify({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: ` continuation-chunk-${state.promptCalls}` },
      });
      return state.promptCalls < 3
        ? { stopReason: "max_turn_requests", usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } }
        : { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } };
    }

    // 只有工具、没有正文的收尾：宿主应补一次轻量总结 prompt（且只补一次）。
    if (behavior === "empty-final") {
      if (state.promptCalls === 1) {
        await notify({
          sessionUpdate: "tool_call",
          toolCallId: "tc-empty",
          title: "Mock tool",
          kind: "execute",
          status: "completed",
          rawInput: { cmd: "echo hi" },
          rawOutput: { out: "hi" },
        });
        return { stopReason: "end_turn" };
      }
      await notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "nudged-summary-text" } });
      return { stopReason: "end_turn" };
    }

    // Exercise the Devin diagnostics shim end-to-end; a real non-Devin client
    // would reject this extension method.
    let diag = "diag-miss";
    try {
      await ctx.client.request("_cognition.ai/request_diagnostics", {});
      diag = "diag-ok";
    } catch { /* client does not implement the extension */ }
    await notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `mock-chunk ${diag}` } });
    await notify({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: ` model=${configOptions.find((item) => item.id === "model")?.currentValue},fast=${configOptions.find((item) => item.id === "fast")?.currentValue}`,
      },
    });

    if (behavior === "toolcall") {
      await notify({ sessionUpdate: "usage_update", used: 13, size: 256 });
      await notify({
        sessionUpdate: "tool_call",
        toolCallId: "tc-1",
        title: "Mock tool",
        kind: "execute",
        status: "in_progress",
        rawInput: { cmd: "echo hi" },
      });
      await notify({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-1",
        status: "completed",
        rawOutput: { out: "hi" },
      });
      return { stopReason: "end_turn", usage: { inputTokens: 13, outputTokens: 5, totalTokens: 18 } };
    }

    if (behavior !== "default" && behavior !== "auth") {
      return { stopReason: "end_turn" };
    }

    const permission = await ctx.client.request(acp.methods.client.session.requestPermission, {
      sessionId: ctx.params.sessionId,
      toolCall: {
        toolCallId: "permission-tool",
        title: "Permission tool",
        name: "mock-tool",
        kind: "execute",
      },
      options: [
        { kind: "allow_once", name: "Allow once", optionId: "allow" },
        { kind: "reject_once", name: "Reject once", optionId: "reject" },
      ],
    });

    await notify({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: permission.outcome.outcome === "selected"
          ? ` permission-selected-${permission.outcome.optionId}`
          : " permission-cancelled",
      },
    });
    if (state.authed) {
      await notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: " authed-via-mock" } });
    }
    return { stopReason: "end_turn" };
  })
  .onNotification(acp.methods.agent.session.cancel, () => {
    if (behavior === "ignore-cancel") return;
    state.cancelled = true;
    state.cancelResolve?.();
  });

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);
app.connect(stream);
