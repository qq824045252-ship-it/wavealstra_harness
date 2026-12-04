import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type {
  AgentDeleteUserMessageRequest,
  AgentPromptRequest,
  AgentRegenerateRequest,
  AgentSubmissionReceipt,
  AgentUiPatch,
  AuthLoginRequest,
  TaskHistoryTarget,
} from "../../shared/agent-ipc";
import { DOTS_TASK_ID } from "../../shared/dots";
import type { ConversationGoalVersionWitness } from "../../shared/conversation-goal";
import type { ConversationInteractionAnswer } from "../../shared/conversation-interaction";
import type { InputPredictionRequest } from "../../shared/input-prediction";
import { normalizeDreamSettings, normalizeRssSubscriptions } from "../../shared/dots-discovery";
import { normalizeDotsGoogleRules } from "../../shared/dots-google";
import { resolveDotsPreferences } from "../../shared/dots-settings";
import { AgentService, type AgentTaskLifecycleEvent } from "../agent/AgentService";
import { createArtifactDomain, type ArtifactDomain } from "../artifact/ArtifactDomainSetup";
import { search as searchDotsPublicWeb } from "../capabilities/web-access/gemini-search";
import { CronService } from "../cron/CronService";
import { AppDatabase } from "../db/AppDatabase";
import { DotsActions } from "../dots/DotsActions";
import { deliverCoreDotsReplies } from "../dots/CoreDotsReplyDriver";
import { DotsDelegations } from "../dots/DotsDelegations";
import { DotsDiscovery } from "../dots/DotsDiscovery";
import { DotsGoogleAccounts } from "../dots/DotsGoogleAccounts";
import { DotsGoogleMonitor } from "../dots/DotsGoogleMonitor";
import { DotsGoogleReads } from "../dots/DotsGoogleReads";
import { DotsProactiveDelivery } from "../dots/DotsProactiveDelivery";
import { TodoFollowUp } from "../todo/TodoFollowUp";
import { TodoInboxService } from "../todo/TodoInboxService";
import { normalizeDotsTodoSettings } from "../../shared/todo-domain";
import { DotsReporting } from "../dots/DotsReporting";
import { GadgetRegistry } from "../gadget/GadgetRegistry";
import { GadgetRepository } from "../gadget/GadgetRepository";
import { GadgetRuntime } from "../gadget/GadgetRuntime";
import { GadgetService } from "../gadget/GadgetService";
import { GadgetStorage } from "../gadget/GadgetStorage";
import { LibraryService } from "../library/LibraryService";
import { MemoryService } from "../memory/MemoryService";
import { NotificationService } from "../notification/NotificationService";
import { getMyBuddyBinDir, getMyBuddyDir } from "../paths";
import type { CoreBusinessClient, CoreExecutionDispatch } from "../platform/core-business-client";
import type { RuntimeDotsRecoveryGuard } from "../platform/runtime-audit";
import { ProjectAttentionTracker } from "../project/ProjectAttention";
import { ProjectRepository } from "../project/ProjectRepository";
import { ProjectService } from "../project/ProjectService";
import { PythonProjectBindingStore } from "../runtime/PythonProjectBindingStore";
import { TaskBoardRepository } from "../task/TaskBoardRepository";
import { TaskExecutionWorkspace } from "../task/TaskExecutionWorkspace";
import { TaskExecutionWorkspaceLifecycle } from "../task/TaskExecutionWorkspaceLifecycle";
import { TaskTerminalService } from "../terminal/TaskTerminalService";
import { resolveBoundWorkspaceCwd, TerminalHost } from "../terminal/TerminalHost";
import { WorkGraphService } from "../workgraph/WorkGraphService";
import {
  ExecutionHostBridge,
  createDurableBotExecutionRunner,
  type ExecutionBridgeRunner,
} from "./ExecutionHostBridge";
import { buildHostCapabilities, type HostCapabilityFlags } from "./HostCapabilities";
import { PlatformRpcClient } from "./PlatformRpcClient";
import { assertExpectedPiVersion } from "./pi-version";
import { setDefaultPiHostGeneration } from "../agent/durable/DurableStorage";

export interface PiNodeHostOptions {
  hostId?: string;
  hostGeneration?: string;
  dataDirectory?: string;
  dbPath: string;
  storageRoot?: string;
  runtimeAuditExecutable: string;
  repoRoot?: string;
  heartbeatIntervalMs?: number;
  taskWorkspace?: TaskExecutionWorkspace;
  trashRoot?: string;
  libraryRoot?: string;
  models?: ModelRuntime;
  capabilities?: HostCapabilityFlags;
  runGatewayControlCycle?: (cycle: string, channelId: string, extra?: Record<string, unknown>) => Promise<void>;
}

interface ActiveProgressReporter {
  reportProgress(progress: unknown, opts?: { ephemeral?: boolean }): Promise<void>;
}

/**
 * Isolated standalone Pi Node Host process controller (`RC-20`..`RC-22`, `P0-01`..`P0-05`).
 *
 * Owns `ModelRuntime`, `DurableBotService`, `SummaryBudget` compaction, MCP, Subagents,
 * ArtifactDomain, GadgetService, workflow CronService bridge (core-scheduled only),
 * Dots runtime/monitors (`coreControlled`), and Platform RPC proxy outside Electron Main
 * while opening `app.db` strictly read-only.
 */
export class PiNodeHost {
  readonly hostId: string;
  readonly hostGeneration: string;
  readonly dataDirectory: string;
  readonly storageRoot: string;
  readonly declaredCapabilities: string[];
  private db?: AppDatabase;
  private agentService?: AgentService;
  private artifactDomain?: ArtifactDomain;
  private gadgetService?: GadgetService;
  private gadgetRuntime?: GadgetRuntime;
  private cronService?: CronService;
  private terminalHost?: TerminalHost;
  private dotsDelegations?: DotsDelegations;
  private dotsActions?: DotsActions;
  private dotsReporting?: DotsReporting;
  private dotsProactiveDelivery?: DotsProactiveDelivery;
  private dotsGoogleMonitor?: DotsGoogleMonitor;
  private dotsDiscovery?: DotsDiscovery;
  private libraryService?: LibraryService;
  private projectService?: ProjectService;
  private attentionTracker?: ProjectAttentionTracker;
  private workGraphService?: WorkGraphService;
  private taskLifecycle?: TaskExecutionWorkspaceLifecycle;
  private notificationService?: NotificationService;
  private platformRpc?: PlatformRpcClient;
  private bridge?: ExecutionHostBridge;
  private dotsRecoveryCursor = 0;
  private dotsReplyCursor?: string;
  private dotsReplyFlight?: Promise<void>;
  private dotsReplyDirty = false;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private offPatch?: () => void;
  private offReconnect?: () => void;
  private offHostControl?: () => void;
  private offCoreEvent?: () => void;
  private closed = false;
  private progressErrors = 0;

  constructor(private readonly options: PiNodeHostOptions) {
    this.hostId = options.hostId?.trim() || `pi-host-${process.pid}-${randomUUID().slice(0, 8)}`;
    this.hostGeneration = options.hostGeneration?.trim() || `pi-gen-${Date.now()}-${process.pid}`;
    this.dataDirectory = options.dataDirectory?.trim() || getMyBuddyDir();
    this.storageRoot = options.storageRoot?.trim() || join(this.dataDirectory, "durable-bots");
    this.declaredCapabilities = buildHostCapabilities({
      piCore: options.capabilities?.piCore ?? true,
      cron: options.capabilities?.cron ?? true,
      dotsControl: options.capabilities?.dotsControl ?? true,
      gatewayControl: options.capabilities?.gatewayControl ?? Boolean(options.runGatewayControlCycle),
      maintenanceControl: options.capabilities?.maintenanceControl,
      extraKinds: options.capabilities?.extraKinds,
    });
  }

  getProgressErrors(): number {
    return this.progressErrors;
  }

  getAgentService(): AgentService | undefined {
    return this.agentService;
  }

  getArtifactDomain(): ArtifactDomain | undefined {
    return this.artifactDomain;
  }

  getGadgetService(): GadgetService | undefined {
    return this.gadgetService;
  }

  getPlatformRpcClient(): PlatformRpcClient | undefined {
    return this.platformRpc;
  }

  getClient(): CoreBusinessClient | undefined {
    return this.bridge?.connection;
  }

  /** Publishes task UI/lifecycle updates on the persistent host connection, independent of any dispatch. */
  private pushProgressToTask(taskId: string, progress: unknown, opts?: { ephemeral?: boolean }): void {
    const client = this.bridge?.connection;
    if (!client || client.isClosed) return;
    void client.hostEvent(taskId, progress, this.hostGeneration, opts).catch(error => {
      this.progressErrors += 1;
      console.warn("[PiNodeHost] progress delivery failed:", error instanceof Error ? error.message : String(error));
    });
  }

  async start(): Promise<{
    hostId: string;
    hostGeneration: string;
    piVersion: string;
    pid: number;
    capabilities: string[];
  }> {
    if (this.closed) throw new Error("PiNodeHost has been closed");
    const { expected, actual } = assertExpectedPiVersion(this.options.repoRoot);
    setDefaultPiHostGeneration(this.hostGeneration);

    this.db = await AppDatabase.open(this.options.dbPath, {
      runtimeAuditExecutable: this.options.runtimeAuditExecutable,
      runtimeAuditSupervised: true,
      readonly: true,
    });

    const platformRpc = new PlatformRpcClient(() => this.bridge?.connection);
    this.platformRpc = platformRpc;

    const agent = await AgentService.open(this.db, this.options.taskWorkspace, {
      models: this.options.models,
      executionMode: "host",
      coreClient: () => this.bridge?.connection,
    });
    this.agentService = agent;
    if (this.db.runtimeAuditReader) agent.pythonRuntime.setProjectBindingStore(new PythonProjectBindingStore(this.db.runtimeAuditReader));
    agent.setPlatformRpcClient(platformRpc);
    agent.setAuthEventForwarder((kind, data) => {
      this.pushProgressToTask("__models__", { kind, data });
    });

    if (!this.db.runtimeAuditReader) throw new Error("通知服务需要 Rust Core");
    const notifications = new NotificationService({ core: this.db.runtimeAuditReader });
    this.notificationService = notifications;

    // 1. Artifact Domain (isolated under dataDirectory/artifacts; writes route through Rust runtimeAuditReader)
    const artifactDomain = createArtifactDomain(
      this.db.fixtureConnection,
      undefined,
      this.db.runtimeAuditReader,
      join(this.dataDirectory, "artifacts"),
    );
    this.artifactDomain = artifactDomain;
    agent.setArtifactDomain(artifactDomain.service, artifactDomain.coordinator);

    // 2. Gadget Domain (shared Core runtimeAuditReader + storage in dataDirectory/gadgets)
    const gadgetRepository = new GadgetRepository({ core: this.db.runtimeAuditReader });
    const gadgetStorage = new GadgetStorage(join(this.dataDirectory, "gadgets"), this.db.runtimeAuditReader);
    const gadgetRegistry = new GadgetRegistry();
    const gadgetRuntime = new GadgetRuntime(
      gadgetStorage,
      gadgetRegistry,
      () => undefined,
      this.db.runtimeAuditReader,
      { idleTimeoutMs: 5 * 60_000 },
    );
    this.gadgetRuntime = gadgetRuntime;
    const gadgetService = new GadgetService({
      repository: gadgetRepository,
      storage: gadgetStorage,
      registry: gadgetRegistry,
      runtime: gadgetRuntime,
      workspaceExists: async id => {
        if (!this.db) return false;
        const space = this.db.coreIdentity ? await this.db.readSpace(id) : this.db.getSpace(id);
        return Boolean(space);
      },
      workspaceEffectiveArchived: async id => {
        if (!this.db) return false;
        const space = this.db.coreIdentity ? await this.db.readSpace(id) : this.db.getSpace(id);
        return space?.effectiveArchived === true;
      },
      taskExists: async id => {
        if (!this.db) return false;
        const task = this.db.coreIdentity ? await this.db.readTask(id, { includeExpertBinding: false }) : this.db.getTask(id);
        return Boolean(task);
      },
      taskWorkspaceId: async id => {
        if (!this.db) return null;
        const task = this.db.coreIdentity ? await this.db.readTask(id, { includeExpertBinding: false }) : this.db.getTask(id);
        return task?.spaceId ?? null;
      },
      resolveTaskDirectoryAsync: id => agent.resolveTaskExecutionWorkspaceCwdAsync(id),
      workspaceAncestors: async id => {
        if (!this.db) return [];
        if (!this.db.coreIdentity) return this.db.getSpaceAncestors(id).filter(s => !s.effectiveArchived).map(s => s.id);
        const spaces = new Map((await this.db.readSpaces()).map(s => [s.id, s]));
        const out: string[] = [];
        const visited = new Set<string>([id]);
        let cursor = spaces.get(id)?.parentId ?? null;
        while (cursor && !visited.has(cursor)) {
          visited.add(cursor);
          const anc = spaces.get(cursor);
          if (!anc) break;
          if (!anc.effectiveArchived) out.push(anc.id);
          cursor = anc.parentId ?? null;
        }
        return out;
      },
      artifacts: {
        read: async artifactId => {
          const descriptor = await artifactDomain.service.readDescriptor(artifactId);
          const content = await artifactDomain.service.readContent(artifactId);
          if (!descriptor || !content) return null;
          return {
            taskId: descriptor.taskId,
            title: descriptor.title ?? "HTML Gadget",
            kind: descriptor.kind,
            content: content.content,
          };
        },
        write: async ({ taskId, title, content }) => {
          const artifact = await artifactDomain.service.register({ taskId, kind: "html", title, content });
          return { artifactId: artifact.id };
        },
        writeFromGadget: async ({ taskId, title, source }, readOnHost) => {
          const artifact = await artifactDomain.service.registerGadgetHtml(taskId, title, { source, readOnHost });
          return { artifactId: artifact.id };
        },
      },
    });
    this.gadgetService = gadgetService;
    agent.setGadgetDomain(gadgetService);

    // 3. Workflow Cron + Terminal bridge (Core owns all Cron ticks; never call cronService.start() here)
    const terminalHost = new TerminalHost({
      resolveCwdAsync: taskId => agent.resolveTaskExecutionWorkspaceCwdAsync(taskId),
      resolveWorkspaceCwd: workspaceId => {
        const space = this.db?.getSpace(workspaceId);
        if (!space) throw new Error(`工作空间不存在：${workspaceId}`);
        return resolveBoundWorkspaceCwd(space, p => {
          try {
            return existsSync(p) && statSync(p).isDirectory();
          } catch {
            return false;
          }
        });
      },
      resolveWorkspaceCwdAsync: async workspaceId => {
        const space = this.db?.coreIdentity ? await this.db.readSpace(workspaceId) : this.db?.getSpace(workspaceId);
        if (!space) throw new Error(`工作空间不存在：${workspaceId}`);
        return resolveBoundWorkspaceCwd(space, p => {
          try {
            return existsSync(p) && statSync(p).isDirectory();
          } catch {
            return false;
          }
        });
      },
      getShellPath: () => agent.getAppSettings().terminalShellPath || undefined,
      getIsolationLevel: () => agent.getShellIsolationLevel(),
      getPathEntries: () => [getMyBuddyBinDir()],
    });
    this.terminalHost = terminalHost;
    const cronService = new CronService(
      this.db,
      agent,
      () => undefined,
      summary => {
        notifications.post({
          type: summary.status === "success" ? "automation.completed" : "automation.failed",
          level: summary.status === "success" ? "success" : "error",
          title: summary.message ? summary.jobName : summary.status === "success" ? "自动化已完成" : "自动化执行失败",
          body: summary.message ?? `${summary.jobName}${summary.error ? ` · ${summary.error}` : ""}`,
          sourceType: "automation",
          sourceId: summary.jobId,
          taskId: summary.taskId,
          projectId: summary.projectId,
          dedupeKey: `automation:${summary.jobId}:run:${summary.runId}:terminal`,
        });
      },
      agent.nativeImprovement,
      event => {
        notifications.post({
          type: "reminder.due",
          level: "info",
          title: event.jobName,
          body: "定时跟进已到期。你可以让 Dots 继续处理。",
          sourceType: "automation",
          sourceId: event.jobId,
          taskId: DOTS_TASK_ID,
          dedupeKey: `dots-timer:${event.jobId}:${event.occurrence}`,
        });
      },
    );
    this.cronService = cronService;
    agent.setLocalWorkflowServices({
      cron: cronService,
      terminal: new TaskTerminalService(terminalHost),
    });

    // 4. Dots runtime & Core-controlled monitors (zero local polling timers)
    const taskBoard = new TaskBoardRepository({ core: this.db.runtimeAuditReader });
    const notifyDotsChanged = () => {
      this.pushProgressToTask(DOTS_TASK_ID, { kind: "dots_changed" }, { ephemeral: true });
    };
    const dotsDelegations = new DotsDelegations(
      this.db.fixtureConnection,
      (id, operation) => agent.dotsSubmission(id, operation),
      notifyDotsChanged,
      () => resolveDotsPreferences(agent.getAppSettings().dotsSettings).summaryIntervalSeconds * 1_000,
      this.db.runtimeAuditReader,
    );
    dotsDelegations.setLiveOutputListener((operationId, output) => {
      this.pushProgressToTask(DOTS_TASK_ID, { kind: "dots_live_output", operationId, output }, { ephemeral: true });
    });
    dotsDelegations.setCoreReplyReadyListener(() => {
      this.scheduleDotsReplyDelivery();
    });
    this.dotsDelegations = dotsDelegations;
    const dotsActions = new DotsActions(
      this.db,
      agent,
      {
        link: (...args) => dotsDelegations.link(...args),
        list: () => dotsDelegations.listAsync(),
        observeTool: event => dotsDelegations.observeTool(event),
        observeProgress: (...args) => dotsDelegations.observeProgress(...args),
        rememberOrigin: (source, origin) => dotsDelegations.rememberOrigin(source, origin),
        changed: () => {
          dotsDelegations.refresh();
          notifyDotsChanged();
          this.scheduleDotsReplyDelivery();
        },
        failed: (...args) => dotsDelegations.failed(...args),
        preferences: () => resolveDotsPreferences(agent.getAppSettings().dotsSettings),
        fileNotice: event => notifications.publishPersisted({
          type: "reminder.due",
          level: "info",
          title: "Dots 文件订阅",
          body: `${event.file} 已变化。你可以让 Dots 继续处理。`,
          sourceType: "task",
          sourceId: event.taskId,
          taskId: DOTS_TASK_ID,
          dedupeKey: `dots-watch:${event.id}:${event.revision}`,
        }),
        progressNotice: event => notifications.post({
          type: "reminder.due",
          level: "info",
          title: "Dots 事项进展",
          body: event.text,
          sourceType: "task",
          sourceId: event.taskId,
          taskId: DOTS_TASK_ID,
          dedupeKey: `dots-checkpoint:${event.operationId}`,
        }),
        failedTask: event => notifications.post({
          type: "task.failed",
          level: "error",
          title: "任务派发失败",
          body: `${event.title} · ${event.reason}`,
          sourceType: "task",
          sourceId: event.taskId,
          taskId: event.taskId,
          dedupeKey: `task:${event.taskId}:dispatch-failed`,
        }),
      },
      taskBoard,
    );
    this.dotsActions = dotsActions;
    const dotsReporting = new DotsReporting(
      this.db.fixtureConnection,
      () => agent.isTaskBusy(DOTS_TASK_ID),
      (prompt, signal, onText) => agent.generateDotsReport(prompt, signal, onText),
      (reply, current, eventKey) => agent.appendDotsReply(reply, current, eventKey),
      draft => this.pushProgressToTask(DOTS_TASK_ID, { kind: "dots_report_draft", draft }, { ephemeral: true }),
      this.db.runtimeAuditReader,
    );
    this.dotsReporting = dotsReporting;
    agent.setDotsForeground(() => dotsReporting.beginForeground());
    if (this.db.fixtureConnection) dotsDelegations.connect(
      (job, request) => dotsActions.followup(job, request),
      (reply, current) => dotsReporting.append(reply, current),
      taskId => dotsActions.allowsResult(taskId),
      kind => dotsActions.allowsReply(kind),
    );
    agent.setDotsActions(dotsActions);

    const dotsProactive = new DotsProactiveDelivery(
      this.db.fixtureConnection,
      () => agent.getAppSettings().dotsSettings?.followupMode === "paused",
      (key, text, todo, current) => agent.appendDotsProactive(key, text, todo, current),
      this.db.runtimeAuditReader,
    );
    this.dotsProactiveDelivery = dotsProactive;

    // 待办跟催：只认领 Dots 自己推送的、未读的，按设置节奏补一次；已读即停。
    const todoFollowUp = new TodoFollowUp(
      new TodoInboxService({ core: this.db.runtimeAuditReader, fixture: this.db.fixtureConnection }),
      () => normalizeDotsTodoSettings(agent.getAppSettings().dotsTodoSettings),
      (notice) => {
        dotsProactive.post({ key: notice.key, source: "Todo", title: "Dots · 待办还没看", body: notice.text, todo: notice.todo });
      },
    );

    const dotsGoogleAccounts = new DotsGoogleAccounts(
      join(this.dataDirectory, "dots", "google"),
      async () => undefined,
      async () => undefined,
      [],
    );
    const dotsGoogleMonitor = new DotsGoogleMonitor(
      dotsGoogleAccounts,
      () => normalizeDotsGoogleRules(agent.getAppSettings().dotsSettings?.google),
      () => agent.getAppSettings().dotsSettings?.followupMode === "paused",
      notice => {
        dotsProactive.post({ ...notice, source: "Google" });
        notifications.post({
          type: "reminder.due",
          level: "info",
          title: notice.title,
          body: notice.body,
          sourceType: "automation",
          sourceId: "dots-google",
          taskId: DOTS_TASK_ID,
          dedupeKey: notice.key,
        });
      },
    );
    this.dotsGoogleMonitor = dotsGoogleMonitor;

    const memoryKernel = new MemoryService(this.db);
    const dreamPreferences = async () => {
      const settings = agent.getAppSettings();
      if (!settings.memoryEnabled || settings.dotsSettings?.memoryMode === "off") return [];
      const now = Date.now();
      return (await memoryKernel.readExactScope("task", DOTS_TASK_ID, ["active"], 120))
        .filter(entry => entry.kind === "preference" && (!entry.validFrom || entry.validFrom <= now) && (!entry.validUntil || entry.validUntil >= now));
    };

    const dotsDiscovery = new DotsDiscovery(
      join(this.dataDirectory, "dots", "discovery"),
      () => {
        const { dotsSettings } = agent.getAppSettings();
        return {
          rss: normalizeRssSubscriptions(dotsSettings?.rss),
          dream: normalizeDreamSettings(dotsSettings?.dream),
          paused: dotsSettings?.followupMode === "paused",
        };
      },
      notice => {
        dotsProactive.post(notice);
        notifications.post({
          type: "automation.completed",
          level: "info",
          title: notice.title,
          body: notice.body,
          sourceType: "automation",
          sourceId: "dots-discovery",
          taskId: DOTS_TASK_ID,
          dedupeKey: notice.key,
        });
      },
      async (query, signal) => {
        const result = await searchDotsPublicWeb(query, {
          signal,
          numResults: 6,
          recencyFilter: "week",
          includeContent: false,
          budget: { remaining: 3, deadline: Date.now() + 30_000 },
        });
        if (!result.results.length && !result.providerRuns?.some(run => run.status === "success" || run.status === "empty")) {
          throw new Error("网页搜索没有可用结果回执。");
        }
        return result.results;
      },
      async (topic, items, signal) => {
        const output = await agent.generateDotsDream(
          JSON.stringify({ topic, results: items.map((item, index) => ({ index: index + 1, title: item.title, excerpt: item.summary })) }),
          AbortSignal.any([signal, AbortSignal.timeout(45_000)]),
        );
        const parsed = JSON.parse(output.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "")) as {
          items?: Array<{ index: number; summary: string }>;
        };
        const seen = new Set<number>();
        const selected = (Array.isArray(parsed.items) ? parsed.items : []).flatMap(item => {
          if (!Number.isInteger(item?.index) || seen.has(item.index) || typeof item.summary !== "string" || !item.summary.trim()) return [];
          const original = items[item.index - 1];
          if (!original) return [];
          seen.add(item.index);
          return [{ ...original, summary: item.summary.trim().slice(0, 220) }];
        }).slice(0, 3);
        if (!selected.length) throw new Error("Dream 模型未返回可验证的条目编号。");
        return selected;
      },
      tag => {
        const words = [tag.name, ...tag.query.split(/[\s、，,]+/)].map(word => word.toLowerCase()).filter(word => word.length >= 2);
        return dreamPreferences()
          .then(entries => entries.filter(entry => words.some(word => `${entry.title} ${entry.content}`.toLowerCase().includes(word))).length);
      },
    );
    this.dotsDiscovery = dotsDiscovery;
    agent.setDotsResident({
      discovery: dotsDiscovery,
      google: new DotsGoogleReads(dotsGoogleAccounts, () => normalizeDotsGoogleRules(agent.getAppSettings().dotsSettings?.google)),
    });

    // Phase 1: enter bootstrapping readiness (blocks new dispatches while recovering) & start heartbeat.
    const bootstrapReply = await this.db.runtimeAuditReader?.piHost<{
      accepted?: boolean;
      rejected?: boolean;
      reason?: string;
    }>({
      action: "bootstrap",
      hostId: this.hostId,
      pid: process.pid,
      hostGeneration: this.hostGeneration,
      storageRoot: this.storageRoot,
      dbPath: this.options.dbPath,
      piVersion: actual,
      expectedPiVersion: expected,
    });
    if ((this.db.coreIdentity || bootstrapReply) && (!bootstrapReply?.accepted || bootstrapReply.rejected)) {
      throw new Error(`PiNodeHost bootstrap rejected: ${bootstrapReply?.reason ?? "missing or fenced receipt"}`);
    }

    const heartbeatMs = Math.max(500, this.options.heartbeatIntervalMs ?? 5_000);
    this.heartbeatTimer = setInterval(() => {
      const bridgeClient = this.bridge?.connection;
      const client = bridgeClient && !bridgeClient.isClosed ? bridgeClient : this.db?.runtimeAuditReader;
      if (this.closed || !client) return;
      void client.piHost<{ accepted?: boolean; rejected?: boolean }>({
        action: "heartbeat",
        hostId: this.hostId,
        pid: process.pid,
        hostGeneration: this.hostGeneration,
      }).then(reply => {
        if (reply && (!reply.accepted || reply.rejected)) {
          console.warn("[PiNodeHost] Generation fenced or lost ownership; shutting down host", this.hostGeneration);
          void this.close().catch(() => undefined);
        }
      }).catch(() => undefined);
    }, heartbeatMs);
    this.heartbeatTimer.unref?.();

    // Phase 2: controlled recovery under bootstrapping fence before admitting new work.
    const recoverPersistedTasks = async () => {
      const [initialized, reconciled] = await Promise.allSettled([agent.init(), gadgetService.recoverStorage()]);
      if (initialized.status === "rejected") throw initialized.reason;
      if (reconciled.status === "rejected") throw reconciled.reason;
      return agent.resumePersistedTasks();
    };
    const [tasks, notices] = await Promise.allSettled([
      recoverPersistedTasks(),
      dotsProactive.restoreNotifications(key => dotsDiscovery.retainedLinks(key)),
    ]);
    if (tasks.status === "rejected") throw tasks.reason;
    if (notices.status === "rejected") throw notices.reason;
    const recoveredTaskIds = tasks.value;
    cronService.refreshDotsPolicy();

    // 5. Background maintenance services owned strictly under Core's maintenance_control dispatches.
    const libraryService = new LibraryService(this.db, {
      libraryRoot: this.options.libraryRoot ?? join(this.dataDirectory, "library"),
    });
    this.libraryService = libraryService;
    const projectRepository = new ProjectRepository(this.db.fixtureConnection, this.db.runtimeAuditReader);
    const projectService = new ProjectService(projectRepository, memoryKernel);
    this.projectService = projectService;
    this.attentionTracker = new ProjectAttentionTracker(projectService);
    const workGraphService = new WorkGraphService(this.db);
    this.workGraphService = workGraphService;
    const taskWorkspace = this.options.taskWorkspace ?? new TaskExecutionWorkspace(join(this.dataDirectory, "task-workspaces"));
    this.taskLifecycle = new TaskExecutionWorkspaceLifecycle({
      db: this.db,
      workspace: taskWorkspace,
      trashRoot: this.options.trashRoot ?? join(this.dataDirectory, "task-workspaces-trash"),
      onPurgeArtifacts: async taskId => {
        await artifactDomain.service.removeByTask(taskId, { requireTrashed: true });
      },
      onPurge: async taskId => {
        await agent.purgeDurableTask(taskId).catch(() => undefined);
        try { agent.clearTaskConnectorIds(taskId); } catch { /* ignore */ }
        await gadgetService.deleteByTask(taskId).catch(() => undefined);
        await workGraphService.cleanupByNodeAsync("task", taskId);
      },
    });

    this.offPatch = agent.onPatch((patch: AgentUiPatch) => {
      dotsDelegations.onPatch(patch);
      if ("taskId" in patch && typeof patch.taskId === "string") {
        const ephemeral = patch.type === "text_delta" || patch.type === "thinking_delta";
        this.pushProgressToTask(patch.taskId, { kind: "ui_patch", patch }, ephemeral ? { ephemeral: true } : undefined);
      }
    });
    agent.setTaskLifecycleListener((event: AgentTaskLifecycleEvent) => {
      this.pushProgressToTask(event.taskId, { kind: "task_lifecycle", event });
    });

    const runDotsControlCycle = async (cycleKey: string): Promise<void> => {
      switch (cycleKey) {
        case "delegation_delivery":
          await this.deliverDotsReplies(agent, dotsReporting);
          return;
        case "delegation_recover":
          await this.recoverDotsDelegations(agent);
          return;
        case "google":
          await dotsGoogleMonitor.runCycle();
          return;
        case "discovery":
          await dotsDiscovery.runCycle();
          return;
        case "proactive":
        case "proactive_delivery":
          await todoFollowUp.runCycle();
          await dotsProactive.runCycle();
          return;
        case "file_watch":
        case "watches":
          await dotsActions.runCoreFileWatchCycle();
          return;
        default:
          throw new Error(`Unsupported Dots control cycle: ${cycleKey}`);
      }
    };

    const baseRunner = createDurableBotExecutionRunner({
      submit: req => agent.prompt(req, { durableAdmissionOnly: true }),
      submitCron: req => agent.prompt(req),
      waitForSubmission: receipt => agent.waitForSubmission(receipt),
      abort: id => agent.abort(id),
      stopObservedRun: id => agent.stopDotsTarget(id),
      findSubmission: (id, op) => agent.findSubmission(id, op),
      isTaskBusy: id => agent.isTaskBusy(id),
      resolveAvailableModelId: id => agent.resolveAvailableModelId(id),
      dotsSubmission: (id, op) => agent.dotsSubmission(id, op),
      ...(this.options.capabilities?.dotsControl !== false ? { runDotsControlCycle } : {}),
      ...(this.options.runGatewayControlCycle ? { runGatewayControlCycle: this.options.runGatewayControlCycle } : {}),
    });

    const runner: ExecutionBridgeRunner = {
      start: async (dispatch: CoreExecutionDispatch, helpers) => {
        const taskId = dispatch.execution.taskId;
        if (dispatch.execution.kind === "pi_turn") {
          return await this.runPiTurnDispatch(agent, dispatch, helpers);
        }
        if (dispatch.execution.kind === "pi_compact") {
          const outcome = await agent.compactTask(taskId);
          // TaskCompactionResultDto carries structured ok/code/state (e.g. NOTHING_TO_COMPRESS,
          // TASK_BUSY, cancelled); only an unexpected throw should fail the Core transport.
          return { status: "completed", result: outcome };
        }
        if (dispatch.execution.kind === "pi_control") {
          return await this.runPiControlDispatch(agent, dispatch, helpers);
        }
        if (dispatch.execution.kind === "maintenance_control") {
          return await this.runMaintenanceControlDispatch(dispatch);
        }
        return await baseRunner.start(dispatch, helpers);
      },
      cancel: async (executionId, taskId) => {
        if (taskId === DOTS_TASK_ID || executionId.startsWith("dots-")) {
          await agent.abort(taskId);
          return;
        }
        await baseRunner.cancel?.(executionId, taskId);
      },
      pause: async (executionId, taskId) => {
        await baseRunner.pause?.(executionId, taskId);
      },
    };

    const bridge = new ExecutionHostBridge(
      this.options.runtimeAuditExecutable,
      this.options.dbPath,
      this.dataDirectory,
      runner,
      this.hostId,
      this.hostGeneration,
    );
    this.bridge = bridge;

    const registerWithCore = async (
      client: CoreBusinessClient,
      closeOnReject: boolean,
      recovered: string[],
    ): Promise<boolean> => {
      platformRpc.attach(client);
      this.offCoreEvent?.();
      this.offCoreEvent = client.onCoreEvent(ev => {
        dotsDelegations.handleCoreEvent(ev);
      });
      this.offHostControl?.();
      this.offHostControl = client.onHostControlInvoke(invoke => {
        void (async () => {
          try {
            const rpcDispatch: CoreExecutionDispatch = {
              targetRole: "execution-host",
              targetEpoch: 0,
              coreGeneration: "",
              action: "start",
              execution: {
                executionId: `rpc:${invoke.callId}`,
                idempotencyKey: invoke.callId,
                ownerGeneration: "",
                sourceRole: "ui",
                sourceClientId: "",
                sourceEpoch: 0,
                taskId: invoke.taskId,
                kind: "pi_control",
                payload: { ...invoke.payload, controlAction: invoke.action },
                status: "running",
                revision: 1,
                attempt: 1,
                createdAtMs: Date.now(),
                updatedAtMs: Date.now(),
              },
            };
            const noopHelpers: ActiveProgressReporter = { reportProgress: async () => undefined };
            const outcome = await this.runPiControlDispatch(agent, rpcDispatch, noopHelpers);
            if (outcome.status === "completed") {
              await client.replyHostControl(invoke.callId, { ok: true, result: outcome.result })
                .catch(error => console.warn("[PiNodeHost] host control reply failed:", error));
            } else {
              await client.replyHostControl(invoke.callId, {
                ok: false,
                errorMessage: outcome.errorMessage || "Pi Node Host control call failed",
              }).catch(error => console.warn("[PiNodeHost] host control reply failed:", error));
            }
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            await client.replyHostControl(invoke.callId, { ok: false, errorMessage: msg })
              .catch(replyError => console.warn("[PiNodeHost] host control reply failed:", replyError));
          }
        })();
      });
      const registration = await client.piHost<{
        accepted?: boolean;
        rejected?: boolean;
        reason?: string;
      }>({
        action: "register",
        hostId: this.hostId,
        pid: process.pid,
        hostGeneration: this.hostGeneration,
        storageRoot: this.storageRoot,
        dbPath: this.options.dbPath,
        piVersion: actual,
        expectedPiVersion: expected,
        capabilities: this.declaredCapabilities,
        recoveredTaskIds: recovered,
        requireManifest: true,
      });
      if (!registration?.accepted || registration.rejected) {
        if (closeOnReject) {
          console.warn("[PiNodeHost] Registration rejected after reconnect:", registration?.reason ?? "rejected");
          await this.close().catch(() => undefined);
          return false;
        }
        throw new Error(`PiNodeHost registration rejected: ${registration?.reason ?? "rejected"}`);
      }
      return true;
    };

    this.offReconnect = bridge.onReconnected(async reconnectedClient => {
      if (this.closed) return;
      await registerWithCore(reconnectedClient, true, []);
    });

    const initialClient = await bridge.connect();
    try {
      await registerWithCore(initialClient, false, recoveredTaskIds);
    } catch (error) {
      await this.close().catch(() => undefined);
      throw error;
    }

    return {
      hostId: this.hostId,
      hostGeneration: this.hostGeneration,
      piVersion: actual,
      pid: process.pid,
      capabilities: [...this.declaredCapabilities],
    };
  }

  private async recoverDotsDelegations(agent: AgentService): Promise<void> {
    const core = this.db?.runtimeAuditReader;
    const client = this.bridge?.connection;
    if (!core || !client) throw new Error("Core Dots 委派恢复通道未就绪");
    const page = await core.readDotsRecoveryPage(this.dotsRecoveryCursor);
    if (!page || !Array.isArray(page.rows)) throw new Error("Core 未确认 Dots 待恢复委派");
    if (page.nextAfterSeq !== null && (!Number.isSafeInteger(page.nextAfterSeq) || page.nextAfterSeq <= this.dotsRecoveryCursor)) {
      throw new Error("Core 的 Dots 恢复分页位置无效");
    }
    for (const candidate of page.rows) {
      if (this.closed || this.bridge?.connection !== client) return;
      const preferences = resolveDotsPreferences(agent.getAppSettings().dotsSettings);
      const reply = await client.submitExecution({ executionId: `pi:${candidate.taskId}:${candidate.operationId}`,
        idempotencyKey: candidate.operationId, taskId: candidate.taskId, kind: "pi_turn",
        dotsRecovery: { sequence: candidate.sequence, spaceIds: preferences.spaceIds,
          allowAutomatic: preferences.followupMode === "continue" },
      });
      if (reply.code === "OVERLOADED") return;
      if (reply.status !== "ok" && reply.code !== "DOTS_RECOVERY_NOT_CURRENT") {
        console.warn("[Dots] Core 拒绝恢复委派", candidate.operationId, reply.code);
      }
    }
    this.dotsRecoveryCursor = page.nextAfterSeq ?? 0;
  }

  private scheduleDotsReplyDelivery(): void {
    if (this.closed || !this.agentService || !this.dotsReporting || !this.dotsActions || this.db?.fixtureConnection) return;
    void this.deliverDotsReplies(this.agentService, this.dotsReporting).catch(error => {
      console.warn("[Dots] 即时回传触发失败", error);
    });
  }

  private async deliverDotsReplies(agent: AgentService, reporting: DotsReporting): Promise<void> {
    if (this.dotsReplyFlight) {
      this.dotsReplyDirty = true;
      return this.dotsReplyFlight;
    }
    const run = (async () => {
      do {
        this.dotsReplyDirty = false;
        const db = this.db, core = db?.runtimeAuditReader, actions = this.dotsActions;
        if (!db || !core || !actions) throw new Error("Core Dots 回传未就绪");
        const result = await deliverCoreDotsReplies({
          core,
          readTask: taskId => db.readTask(taskId, { includeExpertBinding: false }),
          preferences: () => resolveDotsPreferences(agent.getAppSettings().dotsSettings),
          followup: (job, request) => actions.followup(job, request),
          allowsReply: kind => actions.allowsReply(kind),
          append: (reply, current, eventKey) => reporting.append(reply, current, eventKey),
          alive: () => !this.closed,
          onChanged: () => this.pushProgressToTask(DOTS_TASK_ID, { kind: "dots_changed" }, { ephemeral: true }),
          cursor: this.dotsReplyCursor,
        });
        this.dotsReplyCursor = result.nextCursor;
      } while (this.dotsReplyDirty && !this.closed);
    })().finally(() => {
      this.dotsReplyFlight = undefined;
    });
    this.dotsReplyFlight = run;
    return run;
  }

  private async runPiTurnDispatch(
    agent: AgentService,
    dispatch: CoreExecutionDispatch,
    helpers: ActiveProgressReporter,
  ): Promise<{ status: "completed" | "failed" | "cancelled" | "paused" | "unknown"; result?: unknown; errorMessage?: string }> {
    const { dotsRecovery, ...payload } = dispatch.execution.payload as Partial<AgentPromptRequest> & {
      prompt?: string;
      durableAdmissionOnly?: boolean;
      waitForSettled?: boolean;
      dotsRecovery?: RuntimeDotsRecoveryGuard;
    };
    const req = this.promptRequestFor(dispatch, payload);

    const deferred = { status: "paused" as const, result: { dotsRecoveryDeferred: true } };
    let existing: Awaited<ReturnType<AgentService["findSubmission"]>>;
    try { existing = await agent.findSubmission(req.taskId, req.userMessageId); }
    catch { if (dotsRecovery) return deferred; }
    if (existing?.receipt) {
      try { await helpers.reportProgress({ kind: "submission_receipt", result: existing }); }
      catch (error) { console.warn("[PiNodeHost] submission receipt delivery failed:", error); }
      await this.flushDurableSnapshot(agent, req.taskId);
      if (existing.receipt.status === "done") return { status: "completed", result: existing };
      if (existing.receipt.status === "unanswered") return { status: "unknown", result: existing };
      if (payload.waitForSettled === false) return { status: "completed", result: existing };
      const settled = await agent.waitForSubmission(existing.receipt);
      await this.flushDurableSnapshot(agent, req.taskId);
      return this.settledResult(settled);
    }

    if (dotsRecovery) {
      const core = this.db?.runtimeAuditReader;
      const preferences = resolveDotsPreferences(agent.getAppSettings().dotsSettings);
      try {
        const current = await core?.dotsRecoveryCurrent(req.taskId, req.userMessageId,
          { sequence: dotsRecovery.sequence, spaceIds: preferences.spaceIds, allowAutomatic: preferences.followupMode === "continue" });
        if (!current || this.closed) return deferred;
      } catch { return deferred; }
    }

    const accepted = await agent.prompt(req, { durableAdmissionOnly: payload.durableAdmissionOnly ?? true,
      foregroundUser: dispatch.execution.sourceRole === "ui" && !dotsRecovery });
    try { await helpers.reportProgress({ kind: "submission_receipt", result: accepted }); }
    catch (error) { console.warn("[PiNodeHost] submission receipt delivery failed:", error); }
    await this.flushDurableSnapshot(agent, req.taskId);
    if (accepted.cancelled) return { status: "cancelled", result: accepted };
    if (accepted.error) return { status: "failed", result: accepted, errorMessage: accepted.error.message };
    if (!accepted.receipt) return { status: "completed", result: accepted };
    if (payload.waitForSettled === false) return { status: "completed", result: accepted };
    const settled = await agent.waitForSubmission(accepted.receipt);
    await this.flushDurableSnapshot(agent, req.taskId);
    return this.settledResult(settled);
  }

  private promptRequestFor(
    dispatch: CoreExecutionDispatch,
    payload: Partial<AgentPromptRequest> & { prompt?: string },
  ): AgentPromptRequest {
    return {
      ...payload,
      taskId: dispatch.execution.taskId,
      userMessageId: payload.userMessageId ?? dispatch.execution.idempotencyKey,
      assistantMessageId: payload.assistantMessageId ?? `asst-${dispatch.execution.idempotencyKey}`,
      text: typeof payload.text === "string"
        ? payload.text
        : (typeof payload.prompt === "string" ? payload.prompt : ""),
    } as AgentPromptRequest;
  }

  /**
   * The renderer only applies `durable_delta` when it already holds the writer's
   * epoch/revision. Storage reads (`DurableReadOnlyHistory`) deliberately drop both —
   * the epoch is per-runtime and revision restarts at 0 — so a window that reloaded
   * while this host kept the task open can never bootstrap from `history` alone:
   * every delta turns into a resync that throws and the bubble stays on "发送中…".
   * Pushing the authoritative snapshot at turn start and at settle gives each turn a
   * baseline the renderer can continue from.
   */
  private async flushDurableSnapshot(
    agent: AgentService,
    taskId: string,
  ): Promise<void> {
    const history = await agent.loadTaskHistory(taskId, undefined, "current").catch(() => undefined);
    const snapshot = history?.durable;
    if (snapshot && typeof snapshot.epoch === "string" && typeof snapshot.revision === "number") {
      this.pushProgressToTask(taskId, {
        kind: "ui_patch",
        patch: { type: "durable_snapshot", taskId, snapshot },
      });
    }
  }

  private settledResult(settled: Awaited<ReturnType<AgentService["waitForSubmission"]>>) {
    if (settled.cancelled) return { status: "cancelled" as const, result: settled };
    if (settled.error) return { status: "failed" as const, result: settled, errorMessage: settled.error.message };
    if (settled.receipt?.status === "unanswered") return { status: "unknown" as const, result: settled };
    return { status: "completed" as const, result: settled };
  }

  private async runPiControlDispatch(
    agent: AgentService,
    dispatch: CoreExecutionDispatch,
    helpers: ActiveProgressReporter,
  ): Promise<{ status: "completed" | "failed"; result?: unknown; errorMessage?: string }> {
    const payload = dispatch.execution.payload as Record<string, unknown>;
    const control = String(payload.controlAction ?? "");
    switch (control) {
      case "abort": {
        const res = await agent.abort(String(payload.taskId ?? dispatch.execution.taskId));
        return { status: "completed", result: res ?? null };
      }
      case "abortCompaction": {
        const res = await agent.abortCompaction(String(payload.taskId ?? dispatch.execution.taskId));
        return { status: "completed", result: res };
      }
      case "refreshCompactionPolicy": {
        agent.refreshCompactionPolicy();
        return { status: "completed", result: { ok: true } };
      }
      case "regenerate": {
        const res = await agent.regenerate(payload.request as AgentRegenerateRequest);
        return { status: "completed", result: res };
      }
      case "deleteUserMessage": {
        await agent.deleteUserMessage(payload.request as AgentDeleteUserMessageRequest);
        return { status: "completed", result: { ok: true } };
      }
      case "prompt_admit": {
        const request = { ...payload } as Record<string, unknown>;
        for (const key of ["controlAction", "waitForSettled", "dotsRecovery", "durableAdmissionOnly"]) delete request[key];
        const req = this.promptRequestFor(dispatch, request as Partial<AgentPromptRequest> & { prompt?: string });
        // Admission is the whole contract here: the turn keeps streaming through HostEvent, so the
        // caller never waits on a Core execution run (or a progress frame) for a healthy generation.
        const accepted = await agent.prompt(req, { durableAdmissionOnly: true, foregroundUser: true });
        await this.flushDurableSnapshot(agent, req.taskId);
        return { status: "completed", result: accepted };
      }
      case "findSubmission": {
        const res = await agent.findSubmission(String(payload.taskId), String(payload.operationId));
        return { status: "completed", result: res ?? null };
      }
      case "submissionStatus": {
        const receipt = payload.receipt as AgentSubmissionReceipt;
        const res = payload.wait
          ? await agent.waitForSubmission(receipt)
          : await agent.submissionStatus(receipt);
        if (payload.wait) await this.flushDurableSnapshot(agent, receipt.taskId);
        return { status: "completed", result: res };
      }
      // Answers the thin client's resync with the live writer's epoch/revision, which
      // the storage-backed read cannot provide. See flushDurableSnapshot.
      case "durableSnapshot": {
        const target = String(payload.taskId ?? dispatch.execution.taskId);
        const res = await agent.loadTaskHistory(target, payload.beforeEntryId as TaskHistoryTarget | undefined, "current");
        return { status: "completed", result: res };
      }
      case "newDotsConversation": {
        await agent.newDotsConversation();
        return { status: "completed", result: { ok: true } };
      }
      case "openDots": {
        const res = await agent.openDots();
        return { status: "completed", result: res };
      }
      case "extractMemoryPending":
        return { status: "completed", result: await agent.extractKernelPendingTurns(payload.refreshPolicy === true) };
      case "retryMemoryFailed":
        return { status: "completed", result: await agent.retryKernelFailedTurns() };
      case "resumeGoalContinuation":
        return { status: "completed", result: await agent.resumeGoalContinuation(
          String(payload.goalId), dispatch.execution.taskId, payload.witness as ConversationGoalVersionWitness | undefined) };
      case "respondConversationInteraction": {
        const res = await agent.respondConversationInteraction(
          String(payload.interactionId),
          payload.answer as ConversationInteractionAnswer,
        );
        return { status: "completed", result: res };
      }
      case "cancelConversationInteraction": {
        const res = await agent.cancelConversationInteraction(String(payload.interactionId));
        return { status: "completed", result: res };
      }
      case "generateTaskTitle": {
        const res = await agent.generateTaskTitle(String(payload.taskId ?? dispatch.execution.taskId), payload.maxTokens as number | undefined);
        return { status: "completed", result: res };
      }
      case "predictInput": {
        const res = await agent.predictInput(payload.request as InputPredictionRequest);
        return { status: "completed", result: res };
      }
      case "listModels": {
        const res = await agent.listModels();
        return { status: "completed", result: res };
      }
      case "reloadModels": {
        const res = await agent.reloadModels(typeof payload.providerId === "string" ? payload.providerId : undefined);
        return { status: "completed", result: res };
      }
      case "listLoginProviders": {
        const res = await agent.listLoginProviders();
        return { status: "completed", result: res };
      }
      case "setProviderEnabled": {
        const res = await agent.setProviderEnabled(String(payload.providerId), Boolean(payload.enabled));
        return { status: "completed", result: res };
      }
      case "listCredentials": {
        const res = await agent.listCredentials();
        return { status: "completed", result: res };
      }
      case "login": {
        const res = await agent.login(payload.request as AuthLoginRequest);
        return { status: "completed", result: res };
      }
      case "logout": {
        const res = await agent.logout(String(payload.providerId));
        return { status: "completed", result: res };
      }
      case "authRespond": {
        const ok = await agent.authRespond(String(payload.requestId), String(payload.value ?? ""));
        return { status: "completed", result: ok };
      }
      case "authCancel": {
        await agent.authCancel(typeof payload.requestId === "string" ? payload.requestId : undefined);
        return { status: "completed", result: { ok: true } };
      }
      case "generateDotsReport": {
        const ac = new AbortController();
        const text = await agent.generateDotsReport(
          String(payload.prompt ?? ""),
          ac.signal,
          delta => {
            void helpers.reportProgress({ kind: "dots_report_delta", text: delta }, { ephemeral: true }).catch(error => {
              this.progressErrors += 1;
              console.warn("[PiNodeHost] dots report delta delivery failed:", error instanceof Error ? error.message : String(error));
            });
          },
        );
        return { status: "completed", result: text };
      }
      case "generateDotsDream": {
        const ac = new AbortController();
        const text = await agent.generateDotsDream(String(payload.prompt ?? ""), ac.signal);
        return { status: "completed", result: text };
      }
      // Thin-client Main has no model runtime: one-shot auxiliary text (prompt enhance,
      // expert authoring) runs here, on the host that owns the session store.
      case "auxiliaryText": {
        const request = payload.request as
          | { id: string; kind: "btw" | "prompt-enhance" | "authoring" | "dots-report"; parentTaskId?: string;
              cwd: string; instructions: string; prompt: string; modelId?: string; thinking?: "off" | "low" }
          | undefined;
        if (!request || typeof request.id !== "string" || typeof request.prompt !== "string") {
          return { status: "failed", errorMessage: "辅助生成请求缺少 id/prompt" };
        }
        const text = await agent.runAuxiliaryTextForHost(request);
        return { status: "completed", result: text };
      }
      // Same reason: HTML / Office selection rewrite reads the model runtime that only the host owns.
      case "proposeSelectedEdit": {
        const request = payload.request as
          | { modelId: string; instruction: string; html?: string; officeSelection?: string; timeoutMs?: number }
          | undefined;
        if (!request || typeof request.modelId !== "string" || typeof request.instruction !== "string"
          || (request.html === undefined && request.officeSelection === undefined)) {
          return { status: "failed", errorMessage: "编辑改写请求缺少 modelId/instruction/选区" };
        }
        const text = await agent.proposeSelectedEditForHost(request);
        return { status: "completed", result: text };
      }
      // BTW 是长驻多轮会话：宿主才是 runtime 的持有者，Main 只发命令、收快照补丁。
      case "btw": {
        const op = String(payload.op ?? "");
        const btwId = String(payload.btwId ?? "");
        if (!btwId) return { status: "failed", errorMessage: "BTW 命令缺少 btwId" };
        const report = (patch: unknown) => {
          void helpers.reportProgress({ kind: "btw_patch", patch }, { ephemeral: true }).catch(error => {
            this.progressErrors += 1;
            console.warn("[PiNodeHost] btw patch delivery failed:", error instanceof Error ? error.message : String(error));
          });
        };
        agent.bindBtwPatchSink(report);
        try {
          switch (op) {
            case "start": await agent.startBtw(payload.request as never); break;
            case "prompt": await agent.btwPrompt(payload.request as never); break;
            case "abort": await agent.btwAbort(btwId); break;
            case "close": await agent.btwClose(btwId); break;
            case "keepalive": agent.btwKeepalive((payload.btwIds as string[] | undefined) ?? [btwId]); break;
            default: return { status: "failed", errorMessage: `Unknown BTW op: ${op}` };
          }
        } finally {
          agent.bindBtwPatchSink(undefined);
        }
        return { status: "completed", result: { ok: true } };
      }
      case "dotsGoogleStatus": {
        return { status: "completed", result: this.dotsGoogleMonitor?.status() ?? { gmail: {}, calendar: {} } };
      }
      case "dotsGoogleRefresh": {
        if (!this.dotsGoogleMonitor) {
          return { status: "failed", errorMessage: "Dots Google 监视器尚未初始化" };
        }
        if (payload.wait === true) {
          await this.dotsGoogleMonitor.runCycle();
        } else {
          void this.dotsGoogleMonitor.runCycle().catch(error => {
            console.error("[PiNodeHost] dotsGoogleRefresh failed:", error);
          });
        }
        return { status: "completed", result: this.dotsGoogleMonitor.status() };
      }
      case "dotsDiscoveryStatus": {
        return { status: "completed", result: this.dotsDiscovery?.status() ?? { rss: {}, dream: {} } };
      }
      case "dotsDiscoveryRun": {
        if (!this.dotsDiscovery) {
          return { status: "failed", errorMessage: "Dots 常驻探索尚未初始化" };
        }
        const kind = payload.kind;
        if (kind !== "rss" && kind !== "dream") {
          return { status: "failed", errorMessage: "未知的常驻能力。" };
        }
        await this.dotsDiscovery.run(kind, typeof payload.id === "string" ? payload.id : undefined);
        return { status: "completed", result: this.dotsDiscovery.status() };
      }
      case "dotsSettingsRefresh": {
        this.cronService?.refreshDotsPolicy();
        this.dotsActions?.preferencesChanged();
        const tasks: Promise<void>[] = [];
        if (this.dotsGoogleMonitor) tasks.push(this.dotsGoogleMonitor.runCycle());
        if (this.dotsDiscovery) tasks.push(this.dotsDiscovery.runCycle());
        if (this.dotsProactiveDelivery) tasks.push(this.dotsProactiveDelivery.runCycle());
        if (payload.wait === true) {
          const settled = await Promise.allSettled(tasks);
          const failed = settled.find((item): item is PromiseRejectedResult => item.status === "rejected");
          if (failed) {
            const msg = failed.reason instanceof Error ? failed.reason.message : String(failed.reason);
            console.error("[PiNodeHost] dotsSettingsRefresh failed:", failed.reason);
            return { status: "failed", errorMessage: msg };
          }
        } else {
          for (const task of tasks) {
            void task.catch(error => {
              console.error("[PiNodeHost] dotsSettingsRefresh background cycle failed:", error);
            });
          }
        }
        return { status: "completed", result: { ok: true } };
      }
      case "cronList": {
        if (!this.cronService) return { status: "failed", errorMessage: "自动化调度服务尚未初始化" };
        return { status: "completed", result: await this.cronService.readJobs() };
      }
      case "cronOverview": {
        if (!this.cronService) return { status: "failed", errorMessage: "自动化调度服务尚未初始化" };
        return { status: "completed", result: await this.cronService.readOverview() };
      }
      case "cronRuns": {
        if (!this.cronService) return { status: "failed", errorMessage: "自动化调度服务尚未初始化" };
        const limit = typeof payload.limit === "number" ? payload.limit : undefined;
        return { status: "completed", result: await this.cronService.listRuns(limit) };
      }
      case "cronUpsert": {
        if (!this.cronService) return { status: "failed", errorMessage: "自动化调度服务尚未初始化" };
        const saved = await this.cronService.saveUserPlan(payload.job as import("../../shared/agent-ipc").CronJobDto);
        return { status: "completed", result: saved };
      }
      case "cronSetEnabled": {
        if (!this.cronService) return { status: "failed", errorMessage: "自动化调度服务尚未初始化" };
        await this.cronService.setUserPlanEnabled(String(payload.id ?? ""), Boolean(payload.enabled));
        return { status: "completed", result: { ok: true } };
      }
      case "cronRemove": {
        if (!this.cronService) return { status: "failed", errorMessage: "自动化调度服务尚未初始化" };
        await this.cronService.deleteUserPlan(String(payload.id ?? ""));
        return { status: "completed", result: { ok: true } };
      }
      case "cronRunNow": {
        if (!this.cronService) return { status: "failed", errorMessage: "自动化调度服务尚未初始化" };
        await this.cronService.runNow(String(payload.id ?? ""));
        return { status: "completed", result: { ok: true } };
      }
      case "cronDisableProject": {
        if (!this.cronService) return { status: "failed", errorMessage: "自动化调度服务尚未初始化" };
        await this.cronService.withPlanMaintenance(() => this.cronService!.disableProject(String(payload.projectId ?? "")));
        return { status: "completed", result: { ok: true } };
      }
      case "cronDisableTask": {
        if (!this.cronService) return { status: "failed", errorMessage: "自动化调度服务尚未初始化" };
        await this.cronService.withPlanMaintenance(() => this.cronService!.disableTask(String(payload.taskId ?? "")));
        return { status: "completed", result: { ok: true } };
      }
      case "cronSuspendDots": {
        this.cronService?.suspendDotsTimers();
        return { status: "completed", result: { ok: true } };
      }
      case "cronResumeDots": {
        this.cronService?.resumeDotsTimers();
        return { status: "completed", result: { ok: true } };
      }
      default:
        return { status: "failed", errorMessage: `Unsupported Pi control action: ${control}` };
    }
  }

  private async runMaintenanceControlDispatch(
    dispatch: CoreExecutionDispatch,
  ): Promise<{ status: "completed" | "failed"; result?: unknown; errorMessage?: string }> {
    const payload = (dispatch.execution.payload ?? {}) as Record<string, unknown>;
    const cycle = String(payload.maintenanceCycle ?? payload.cycle ?? "").trim();
    const trigger = String(payload.trigger ?? "scheduled");
    switch (cycle) {
      case "library_maintenance": {
        if (!this.libraryService) {
          return { status: "failed", errorMessage: "CAPABILITY_UNAVAILABLE: libraryService not initialized" };
        }
        await this.libraryService.recoverFileDeletes();
        await this.libraryService.recoverLibraryRestores();
        await this.libraryService.recoverPendingExtractions();
        const ftsV2 = await this.libraryService.recoverTextFtsCoverageV2({ batchSize: 20 });
        const chunks = await this.libraryService.backfillMissingChunks({ batchSize: 20 });
        return { status: "completed", result: { cycle, trigger, ftsV2, chunks } };
      }
      case "project_cadence": {
        if (!this.projectService || !this.attentionTracker) {
          return { status: "failed", errorMessage: "CAPABILITY_UNAVAILABLE: project cadence services not initialized" };
        }
        const projectList = await this.projectService.readList(true);
        const projectNameById = new Map(projectList.map(p => [p.id, p.name]));
        const projectIds = Array.isArray(payload.projectIds) && payload.projectIds.length > 0
          ? payload.projectIds.map(String)
          : projectList.map(p => p.id);
        const notifiedProjects: string[] = [];
        for (const projectId of projectIds) {
          try { this.projectService.generateActionProposals(projectId); } catch { /* ignore in readonly/best-effort */ }
          const digest = await this.attentionTracker.readChange(projectId);
          if (digest && (digest.blockerCount > 0 || digest.atRiskCount > 0 || digest.needsConfirmation > 0)) {
            const projectName = projectNameById.get(projectId)
              ?? (await this.projectService.readDetails(projectId))?.name
              ?? "项目";
            const detail = [
              digest.blockerCount > 0 ? `${digest.blockerCount} 个阻塞` : "",
              digest.atRiskCount > 0 ? `${digest.atRiskCount} 个风险` : "",
              digest.needsConfirmation > 0 ? `${digest.needsConfirmation} 项待确认` : "",
            ].filter(Boolean).join(" · ");
            this.notificationService?.post({
              type: "project.attention",
              level: digest.blockerCount > 0 ? "error" : "warning",
              title: "项目需要关注",
              body: `${projectName}${detail ? ` · ${detail}` : ""}`,
              sourceType: "project",
              sourceId: projectId,
              projectId,
              dedupeKey: `project:${projectId}:attention:${digest.fingerprint}`,
            });
            notifiedProjects.push(projectId);
          }
        }
        return { status: "completed", result: { cycle, trigger, checkedProjects: projectIds.length, notifiedProjects } };
      }
      case "trash_purge": {
        if (!this.taskLifecycle) {
          return { status: "failed", errorMessage: "CAPABILITY_UNAVAILABLE: taskLifecycle not initialized" };
        }
        const aligned = trigger === "startup" ? await this.taskLifecycle.alignTrashRetention() : 0;
        const results = await this.taskLifecycle.purgeExpired();
        const purgedTaskIds = results.filter(r => r.removedTaskRow).map(r => r.taskId);
        return { status: "completed", result: { cycle, trigger, aligned, purgedCount: purgedTaskIds.length, purgedTaskIds } };
      }
      case "snapshot_compaction": {
        const migrated = (await this.db?.runtimeAuditReader?.compactSnapshots()) ?? 0;
        return { status: "completed", result: { cycle, trigger, migrated } };
      }
      default:
        return { status: "failed", errorMessage: `Unsupported maintenance cycle: ${cycle || "(empty)"}` };
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    setDefaultPiHostGeneration(undefined);
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    this.offHostControl?.();
    this.offHostControl = undefined;
    this.offCoreEvent?.();
    this.offCoreEvent = undefined;
    this.offReconnect?.();
    this.offReconnect = undefined;
    this.offPatch?.();
    this.offPatch = undefined;
    this.platformRpc?.dispose();
    this.platformRpc = undefined;
    await this.dotsDiscovery?.close().catch(() => undefined);
    await this.dotsGoogleMonitor?.close().catch(() => undefined);
    await this.dotsProactiveDelivery?.close().catch(() => undefined);
    await this.dotsActions?.closeFileWatches().catch(() => undefined);
    try { this.dotsDelegations?.close(); } catch { /* ignore */ }
    await this.dotsDelegations?.flushWrites().catch(() => undefined);
    this.cronService?.stop();
    await this.gadgetRuntime?.disposeAll().catch(() => undefined);
    this.terminalHost?.dispose();
    await this.bridge?.close().catch(() => undefined);
    this.bridge = undefined;
    try {
      this.agentService?.dispose();
    } catch { /* ignore */ }
    await this.agentService?.closeAuditWrites().catch(() => undefined);
    this.agentService = undefined;
    await this.libraryService?.stopSemanticIndexing().catch(() => undefined);
    await this.libraryService?.flushWrites().catch(() => undefined);
    this.libraryService = undefined;
    this.projectService = undefined;
    this.attentionTracker = undefined;
    this.workGraphService = undefined;
    this.taskLifecycle = undefined;
    await this.db?.runtimeAuditReader?.close().catch(() => undefined);
    this.db?.close();
    this.db = undefined;
  }
}
