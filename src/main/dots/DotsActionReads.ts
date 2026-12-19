import { DotsForegroundUnavailable, type DotsForegroundReads, type ForegroundInput } from "./DotsForegroundReads";
import { dotsOriginalTaskFollowUp, dotsForwardingDenied } from "./DotsFollowUpInput";
import { dotsOperationEnabled } from "../../shared/dots-settings";
import { DOTS_TASK_ID, isDotsAutomaticInput, type DotsDelegation, type DotsReplyOrigin } from "../../shared/dots";
import { limitTaskTitle } from "../../shared/task-title";
import { readDotsLibrary } from "./DotsLibrary";
import { DotsIntentChanged } from "./DotsNativeIntent";
import { readNativeResultText, nativeResultHits, type NativeResultHit } from "./DotsNativeResults";
import { dotsExecutionPageSize, dotsTaskArtifactPreviews, dotsTaskExecutionDiagnostics, dotsTaskHistoryPage, dotsTaskMessageExcerpt, dotsTextPage, dotsTextCall } from "./DotsTaskEvidence";
import { type DotsTodoDto, type DotsTodoStatus } from "../../shared/todo-domain";
import { diagnosticText } from "../agent/durable/DurableToolDiagnostics";
import { resolvedPathKey } from "../platform/paths";
import { listWorkspaceFiles, readWorkspaceFile } from "../workspace/WorkspaceService";
import { realpathSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { DotsActionHost, normalizeTaskTitle, required, sameLocalDay, spaceLink, taskLink, todoLine, type DotsActionCore, type DotsActionInput, type DotsExecuteForeground } from "./DotsActionShared";
import type { TaskDto } from "../../shared/agent-ipc";
import { describeDotsSpace } from "./DotsSpaceSummary";

export class DotsActionReads extends DotsActionHost {
  private readonly foregroundReaders = new Map<string, Promise<void>>();
  private readonly handoffs = new Map<string, Promise<unknown>>();

  constructor(core: DotsActionCore) { super(core); }

  public materials(input: DotsActionInput) {
    const library = this.agent.dotsLibrary();
    const taskId = input.targetTaskId ? this.task(input.targetTaskId, input.spaceId).id : undefined;
    const explicitSpace = input.spaceId ? this.space(input.spaceId).id : undefined;
    const scope = library.resolveTaskScope(taskId ?? (explicitSpace ? undefined : DOTS_TASK_ID), undefined, { workspaceFallback: explicitSpace });
    return readDotsLibrary(library, scope, { query: input.query, version: input.version,
      itemId: input.action === "read_material" ? required(input.itemId, "资料 ID") : undefined }, (id, spaceId) => {
      if (this.preferences.spaceIds === null) return true;
      const item = library.getItem(id);
      const owner = library.getSpace(item?.spaceId ?? spaceId ?? "");
      const taskId = item?.sourceTaskId;
      const originSpace = taskId ? this.db.getTask(taskId)?.spaceId : undefined;
      return Boolean(owner && (owner.workspaceId ? this.allowsSpace(owner.workspaceId)
        : taskId ? this.allowsSpace(originSpace) : !owner.projectId));
    });
  }

  public fileWatches(input: DotsActionInput) {
    return this.watches.list(input.targetTaskId).filter(row => {
      const task = this.db.getTask(row.taskId);
      return task && this.allowsSpace(task.spaceId) && this.ordinary(task) && !this.db.isTaskEffectiveArchived(task.id) && task.spaceId === row.spaceId &&
        (!input.spaceId || row.spaceId === input.spaceId) && this.db.getTaskExecutionWorkspaceState(task.id)?.state !== "trashed";
    });
  }

  public async deliveriesPage(input: DotsActionInput, offset: number) {
    const query = input.query?.trim().toLowerCase() ?? "";
    const links = this.hooks.list?.() ?? [];
    const candidates = (input.cursor ? [] : links).filter(item => !input.targetTaskId || item.taskId === input.targetTaskId);
    const hits: Array<NativeResultHit | Pick<DotsDelegation, "title" | "text" | "artifacts" | "taskId"> & {
      status: ReturnType<DotsActionHost["delegationResult"]>["status"]; textTruncated?: true; readTextCall?: ReturnType<typeof dotsTextCall>;
      operationId: string; link: string }> = [];
    for (const item of candidates.reverse()) {
      const task = this.db.getTask(item.taskId);
      if (!task || !this.allowsSpace(task.spaceId) || !this.ordinary(task) || this.db.isTaskEffectiveArchived(task.id) ||
        this.db.getTaskExecutionWorkspaceState(task.id)?.state === "trashed" || (input.spaceId && task.spaceId !== input.spaceId)) continue;
      const result = this.delegationResult(item);
      const artifacts = ("artifacts" in result ? result.artifacts : undefined) ?? item.artifacts;
      if (query && ![item.title, result.text, ...artifacts.map(file => file.name)]
        .some(value => value.toLowerCase().includes(query))) continue;
      hits.push({ operationId: item.id, taskId: task.id, link: taskLink(task), status: result.status, title: item.title,
        ...this.delegationExcerpt(task.id, item.id, result.text, 1200, query), artifacts: artifacts.slice(0, 10) });
      if (hits.length === offset + 21) break;
    }
    const page = { rows: this.db.listTasks()
      .filter(task => this.allowsSpace(task.spaceId) && (!input.spaceId || task.spaceId === input.spaceId)
        && (!input.targetTaskId || task.id === input.targetTaskId))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(task => ({ id: task.id, at: task.updatedAt, rank: task.updatedAt })), next: undefined };
    const delegated = new Set(links.map(item => item.id));
    const batch = page.rows.slice(0,4);
    const last = batch.at(-1);
    const next = last && page.rows.length > batch.length ? {rank:last.rank, at:last.at, id:last.id} : page.next;
    for (const row of batch) {
      if (hits.length >= offset + 21) break;
      const task = this.db.getTask(row.id);
      if (!task || !this.ordinary(task)) continue;
      const binding = this.db.connection.prepare("SELECT directory FROM durable_bot_bindings WHERE task_id=?").get(task.id) as {directory:string} | undefined;
      if (!binding) continue;
      const found = await nativeResultHits({...task, link:taskLink(task)}, binding.directory, query, delegated, offset + 21 - hits.length, this.db.connection);
      this.task(task.id, input.spaceId);
      hits.push(...found);
    }
    const visible = hits.filter(hit => this.allowsResult(hit.taskId));
    const nextOffset = visible.length > offset + 20 ? offset + 20 : undefined;
    return { results: visible.slice(offset, offset + 20), more: Boolean(nextOffset || next),
      nextOffset, next: nextOffset ? undefined : next };
  }

  public async taskDetail(input: DotsActionInput, origin?: DotsReplyOrigin, foreground?: DotsExecuteForeground) {
    const task = await this.inspectTask(input, foreground?.offerFollowUp);
    const deferred = this.deferred.pending(task.id, origin?.conversationId);
    return { ...task, ...(deferred.length ? { deferred } : {}) };
  }

  public async todosAction(input: DotsActionInput) {
    switch (input.action) {
      case "todos": {
        // 只读：任何查询都不写 read_at，否则 Dots 会把自己的跟催关掉。
        const now = Date.now();
        const wanted = input.todoFilter ?? "inbox";
        const statuses: DotsTodoStatus[] | undefined = wanted === "inbox" || wanted === "overdue" || wanted === "today"
          ? ["inbox", "doing"]
          : wanted === "done" ? ["done"] : ["done", "archived"];
        const rows = await this.todos.listAsync({ statuses, query: input.query, limit: 60 });
        const scoped = wanted === "today" ? rows.filter(todo => sameLocalDay(todo.createdAt, now))
          : wanted === "overdue" ? rows.filter(todo => todo.dueAt != null && todo.dueAt < now)
            : rows;
        return {
          count: scoped.length,
          ...(scoped.length > 20 ? { shown: 20, hint: "条目较多，建议用 query 缩小范围或用 todoFilter 切换范围。" } : {}),
          items: scoped.slice(0, 20).map(todo => todoLine(todo, now)),
          note: "查询不会改变未读与跟催状态。",
        };
      }
      case "todo_get": {
        return todoLine(await this.requireTodo(input.todoId));
      }
      case "todo_create": {
        const created = await this.todos.createAsync({
          title: required(input.todoTitle, "待办标题"),
          body: input.todoNote,
          dueAt: input.todoDueAt,
        });
        return todoLine(created);
      }
      case "todo_update": {
        const todo = await this.requireTodo(input.todoId);
        const status = await this.todos.updateAsync({
          id: todo.id,
          title: input.todoTitle,
          body: input.todoNote,
          dueAt: input.todoDueAt,
          expectedUpdatedAt: todo.updatedAt,
        });
        if (status === "stale") throw new Error("这条待办刚被改过，请先用 todos 重新读取再操作。");
        return { id: todo.id, status };
      }
      case "todo_complete":
        return this.setTodoStatus(input.todoId, "done");
      case "todo_reopen":
        return this.setTodoStatus(input.todoId, "inbox");
      case "todo_archive":
        return this.setTodoStatus(input.todoId, "archived");
      case "todo_snooze": {
        const todo = await this.requireTodo(input.todoId);
        const until = input.todoSnoozeUntil;
        if (typeof until !== "number" || !Number.isFinite(until)) throw new Error("todo_snooze 需要 todoSnoozeUntil（毫秒时间戳）。");
        const status = await this.todos.snoozeAsync(todo.id, until);
        if (status === "missing") throw new Error("这条待办不在了。");
        return { id: todo.id, status, snoozedUntil: until };
      }
    }
    return undefined as never;
  }

  public spaces() {
    return this.db.listSpaces().filter(s => this.allowsSpace(s.id) && !s.effectiveArchived && this.isLocalSpace(s))
      .map(space => ({ ...spaceLink(space), ...describeDotsSpace(this.db, space) }));
  }

  public async filesAction(input: DotsActionInput, offset: number, foreground?: DotsExecuteForeground) {
    const space = this.space(input.spaceId);
    const binding = () => required(this.db.resolveWorkspaceExecutionPath(this.space(space.id).id, { requireExisting: true }) ?? undefined, "已绑定的空间目录");
    const path = binding();
    const root = await realpath(path);
    const name = input.action === "files" ? (input.path?.trim() || ".") : required(input.path, "相对文件路径");
    if (isAbsolute(name)) throw new Error("请输入空间内的相对路径");
    const selected = await realpath(resolve(root, name));
    const local = relative(root, selected);
    if (isAbsolute(local) || local === ".." || local.startsWith(".." + sep)) throw new Error("文件超出绑定目录");
    const checkBinding = () => {
      if (resolvedPathKey(binding()) !== resolvedPathKey(path)) throw new Error("读取期间空间已改绑");
      if (!this.agent.dotsAnswerEvidenceAllowed({kind:"file",path:selected})) throw new Error("文件属于未授权给 Dots 的空间");
    };
    checkBinding();
    if (input.action === "files") {
      const entries = await listWorkspaceFiles(selected, 0);
      checkBinding();
      const visible = this.preferences.spaceIds === null ? entries
        : entries.filter(({name}) => this.agent.dotsAnswerEvidenceAllowed({kind:"file",path:resolve(selected,name)}));
      return { files: visible.slice(offset, offset + 100).map(({name,kind}) => ({name,kind,path:relative(root,resolve(selected,name))})),
        nextOffset: visible.length > offset + 100 ? offset + 100 : undefined };
    }
    const data = await readWorkspaceFile(root, local, true);
    checkBinding();
    return { ...(foreground?.read ? { canonicalFile: selected } : {}), path: local, content: data.content.slice(offset, offset + 12000), more: offset + 12000 < data.content.length, truncated: data.truncated };
  }

  public async findTasks(source: string | undefined, query: string | undefined, requestedSpace: string | undefined,
    originalText: string | undefined, offerFollowUp = false) {
    const settings = this.agent.getAppSettings().dotsSettings;
    if (!dotsOperationEnabled(settings, "find_tasks")) throw new Error("Dots 设置已关闭「查找任务」");
    if (query && query.length > 500) throw new Error("任务标题查询最多 500 个字符");
    const identifier = query?.trim();
    const term = normalizeTaskTitle(identifier ?? "");
    const userText = source && !isDotsAutomaticInput(source) ? originalText : undefined;
    const spaceId = this.findTaskSpace(requestedSpace, userText)?.id;
    const linkedIds = source ? this.db.connection.prepare("SELECT DISTINCT task_id FROM dots_delegations WHERE source_message_id=?")
      .pluck().all(source) as string[] : [];
    if (!term && !spaceId && !linkedIds.length) throw new Error("请提供任务标题、获准的工作空间或接续本轮已关联的事项");
    const linked = new Set(linkedIds);
    const allowedSpaces = this.preferences.spaceIds;
    const rows = this.db.connection.prepare(`SELECT id,title,updated_at AS updatedAt FROM tasks
      WHERE id<>@dotsId AND archived=0
      AND (@spaceId IS NULL OR space_id=@spaceId)
      AND (@allowedSpaces IS NULL OR space_id IN (SELECT value FROM json_each(@allowedSpaces)))
      AND (@linkedOnly IS NULL OR id IN (SELECT value FROM json_each(@linkedOnly)))`)
      .all({ dotsId: DOTS_TASK_ID, spaceId: spaceId ?? null, allowedSpaces: allowedSpaces === null ? null : JSON.stringify(allowedSpaces),
        linkedOnly: term || spaceId ? null : JSON.stringify(linkedIds) }) as Pick<TaskDto, "id" | "title" | "updatedAt">[];
    const ranked = rows.flatMap(row => {
      const title = normalizeTaskTitle(row.title);
      const byId = row.id === identifier;
      return byId || title.includes(term) ? [
        { ...row, byId, rank: byId ? 2 : Number(title === term), linked: Number(linked.has(row.id)) },
      ] : [];
    }).sort((a, b) => b.rank - a.rank || b.linked - a.linked || b.updatedAt - a.updatedAt
      || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const limit = 8;
    const tasks: Array<ReturnType<DotsActionHost["summary"]> & { spaceName?: string }> = [];
    for (const candidate of ranked) {
      const task = this.db.getTask(candidate.id);
      if (!task || !this.visibleOrdinaryTask(task) || spaceId && task.spaceId !== spaceId) continue;
      if (tasks.length === limit) return { tasks, more: true };
      tasks.push({ ...this.summary(task), spaceName: task.spaceId ? this.db.getSpace(task.spaceId)?.name : undefined });
      if (candidate.byId) break;
    }
    if (term && tasks.length === 1 && dotsOperationEnabled(settings, "task")) {
      const candidate = tasks[0]!;
      const inspection = await this.inspectTask({ targetTaskId: candidate.id, spaceId: candidate.spaceId ?? undefined }, offerFollowUp);
      const current = this.task(candidate.id, candidate.spaceId ?? undefined);
      if (current.spaceId !== candidate.spaceId) throw new DotsIntentChanged("任务的工作空间已变化，请重新查找");
      const currentSettings = this.agent.getAppSettings().dotsSettings;
      if (!dotsOperationEnabled(currentSettings, "find_tasks")) throw new Error("Dots 设置已关闭「查找任务」");
      if (dotsOperationEnabled(currentSettings, "task")) return { tasks, more: false, inspection };
    }
    return { tasks, more: false };
  }

  async inspectTask(input: Pick<DotsActionInput, "targetTaskId" | "spaceId" | "detail" | "beforeEntryId" | "offset" | "textRef" | "textVersion">, offerFollowUp = false) {
    const { detail, beforeEntryId, offset, textRef, textVersion } = input;
    if (detail !== undefined && detail !== "history" && detail !== "execution" && detail !== "message") throw new Error("未知任务详情类型");
    if (beforeEntryId !== undefined && (detail !== "history" || !Number.isSafeInteger(beforeEntryId) || beforeEntryId < 1))
      throw new Error("历史续页只接受有效的 beforeEntryId");
    if (offset !== undefined && (detail !== "execution" && detail !== "message" || !Number.isSafeInteger(offset) || offset < 0))
      throw new Error("执行诊断和正文续页只接受有效的 offset");
    const task = this.task(input.targetTaskId, input.spaceId);
    const captureScope = (target: TaskDto) => JSON.stringify([
      target.spaceId, target.projectId, target.cwd, target.sessionFile,
      this.db.resolveWorkspaceExecutionPath(target.spaceId), this.db.getTaskExecutionWorkspaceState(target.id)?.directoryName,
    ]);
    const scope = captureScope(task);
    const latestOperationId = this.latestOperation(task.id);
    const checkScope = () => {
      const current = this.task(task.id, input.spaceId);
      if (captureScope(current) !== scope || this.latestOperation(current.id) !== latestOperationId)
        throw new DotsIntentChanged("读取期间原任务工作空间或交办已变化，请重新查看任务");
      return current;
    };
    if (detail === "message") {
      if (!textRef || (offset ?? 0) > 0 && !textVersion) throw new Error("请使用上次返回的 readTextCall 读取正文。");
      let text: string | undefined;
      if ("operationId" in textRef) {
        const item = (this.hooks.list?.() ?? []).find(row => row.id === textRef.operationId && row.taskId === task.id);
        if (item) text = this.delegationResult(item).text;
      } else if ("answerEntryId" in textRef) {
        const binding = this.db.connection.prepare("SELECT directory FROM durable_bot_bindings WHERE task_id=?").get(task.id) as { directory: string } | undefined;
        if (binding && Number.isSafeInteger(textRef.answerEntryId) && textRef.answerEntryId > 0)
          text = await readNativeResultText(binding.directory, textRef.answerEntryId, textRef.historyId);
      } else {
        const { entryId, historyId, messageId } = textRef;
        if (entryId !== undefined && (!historyId || !Number.isSafeInteger(entryId) || entryId < 1))
          throw new Error("历史正文需要原会话和消息定位。");
        const history = await this.agent.loadTaskHistory(task.id, entryId && { aroundEntryId: entryId }, "current");
        const currentHistory = history.page?.historyId ?? history.durable?.historyId;
        if (!historyId || currentHistory === historyId)
          text = history.messages.find(message => message.id === messageId && (entryId === undefined || Number(message.entryId) === entryId))?.text;
      }
      checkScope();
      if (text === undefined) throw new Error("原任务里找不到该条正文。请重新查看历史或交付。");
      return { id: task.id, ...dotsTextPage(text, task.id, textRef, offset ?? 0, textVersion), messages: [], deliveries: [] };
    }
    const history = await this.agent.loadTaskHistory(task.id, beforeEntryId, "current");
    const current = checkScope();

    const summary = this.summary(current);
    const progressTask = this.db.getTask(current.id);
    const progress = summary.status === "waiting_input" && progressTask ? {
      id: current.id, title: current.title, spaceId: current.spaceId ?? null, status: summary.status, updatedAt: current.updatedAt,
      pinned: false, unread: false, wait: { kind: "input" as const }, at: Date.now(), rank: 0, planned: false,
    } : undefined;
    const expanded = detail === "execution";
    const observation = this.agent.getTaskDiagnostics(current.id, expanded ? dotsExecutionPageSize : 30, offset);
    const diagnostics = dotsTaskExecutionDiagnostics(history, observation, expanded);
    const failures = this.agent.getTaskFailuresForDiagnosis(current.id)
      .map(({ id, causeCode, phase, sideEffects, message, nextAction, createdAt, resolvedAt, dismissedAt }) => ({
        id, causeCode, phase, sideEffects, message: diagnosticText(message), nextAction: diagnosticText(nextAction),
        createdAt, resolvedAt, dismissedAt,
      }));
    const deliveries = this.deliveries(current);
    const followUpCall = !detail && offerFollowUp && !summary.running && !this.control(current.id) && latestOperationId &&
      deliveries.some(delivery => delivery.operationId === latestOperationId && delivery.status === "completed")
      ? { action: "follow_up", targetTaskId: current.id, operationId: latestOperationId } : undefined;
    const state = history.durable;
    return { ...summary, latestOperationId, spaceName: current.spaceId ? this.db.getSpace(current.spaceId)?.name : undefined,
      progress: summary.status === "waiting_input" && progress
        ? { ...progress, status: summary.status, unread: false, wait: progress.wait ?? { kind: "input" } } : progress,
      ...(state && { executionState: { status: state.status, outcome: state.outcome, queued: state.queued,
        retry: state.retry && { at: state.retry.at, error: diagnosticText(state.retry.error) }, error: diagnosticText(state.error), modelId: history.modelId } }),
      deliveries,
      ...(detail === "history" ? dotsTaskHistoryPage(history, current.id) : {
        messages: history.messages.slice(-5).map(m => ({ role: m.role,
          ...dotsTaskMessageExcerpt(m, 2400, current.id, history.page?.historyId ?? state?.historyId),
          artifacts: dotsTaskArtifactPreviews(m.artifacts, true) })),
        artifacts: dotsTaskArtifactPreviews(history.artifacts, true),
      }),
      ...(followUpCall ? { followUpCall, followUpInstruction: "本轮用户要求追问。确认这是用户所指的原任务后，传入 followUpCall 调用 dots_action，再根据受理回执回答。" } : {}),
      historyError: diagnosticText(history.historyError),
      executionDiagnostics: { ...diagnostics, failures },
    };
  }

  /** 待办必须按 id 操作；找不到就明确要求重新读取，而不是猜一条相似的。 */
  public async requireTodo(id: string | undefined): Promise<DotsTodoDto> {
    const todoId = required(id, "待办 id");
    const todo = await this.todos.getAsync(todoId);
    if (!todo) throw new Error("没找到这条待办。请先用 todos 核对 id，再操作。");
    return todo;
  }

  public async setTodoStatus(id: string | undefined, status: DotsTodoStatus) {
    const todo = await this.requireTodo(id);
    const result = await this.todos.setStatusAsync(todo.id, status, todo.updatedAt);
    if (result === "stale") throw new Error("这条待办刚被改过，请先用 todos 重新读取再操作。");
    if (result === "missing") throw new Error("这条待办不在了。");
    return { id: todo.id, status, changed: result === "saved" };
  }

  public async inForegroundReadOrder<T>(inputId: string, read: () => Promise<T>) {
    const predecessor = this.foregroundReaders.get(inputId);
    let release!: () => void;
    const pending = new Promise<void>(done => { release = done; });
    this.foregroundReaders.set(inputId, pending);
    try {
      await predecessor;
      return await read();
    } finally {
      release();
      if (this.foregroundReaders.get(inputId) === pending) this.foregroundReaders.delete(inputId);
    }
  }

  public waitingForSuppliedFile(input: DotsActionInput, latest: ForegroundInput, conversation: number) {
    const { spaceId, path } = input;
    if (input.action !== "read_file" || input.allowHandoff !== true || !spaceId || !path ||
        isDotsAutomaticInput(latest.id) || !latest.text.includes(path) ||
        !latest.text.includes(this.space(spaceId).name) ||
        !/(?:已(?:经)?|刚(?:刚)?|重新)\s*(?:补[齐上到好传交]|上传|放[进到入好])|(?:补[齐上好]|上传|放好)了/u.test(latest.text) ||
        !/(?:接着|继续|接续|续办)/u.test(latest.text) ||
        /(?:不要|别|不必|无需)(?:再)?(?:委派|继续|接着|续办)|(?:只|仅)(?:在|用)(?:这个|当前|本)对话/u.test(latest.text)) return;
    const matches = this.db.connection.prepare(
      "SELECT d.task_id AS taskId,d.operation_id AS operationId FROM dots_delegations d " +
      "JOIN dots_reply_origins o ON o.source=d.source_message_id WHERE o.conversation=? AND o.entry<? " +
      "AND d.space_id=? AND d.status='blocked' AND d.interaction_id IS NULL AND instr(d.text,?)>0 " +
      "AND NOT EXISTS(SELECT 1 FROM dots_delegations n WHERE n.task_id=d.task_id AND n.seq>d.seq) " +
      "AND NOT EXISTS(SELECT 1 FROM dots_target_controls c WHERE c.task_id=d.task_id) LIMIT 2",
    ).all(conversation, latest.entryId, spaceId, path) as { taskId: string; operationId: string }[];
    if (matches.length === 1) return matches[0];
  }

  async executeForegroundRead(input: DotsActionInput, inputs: readonly ForegroundInput[], originConversation: number,
    call: string, mayDelegate: () => boolean, mayRead: () => boolean, fresh: () => Promise<void>) {
    const root = inputs[0];
    const latest = inputs.at(-1);
    if (!root || !latest) throw new DotsForegroundUnavailable("无法确认本轮原生输入，前台读取已停止");
    const current = () => {
      this.foreground.state(root.id);
      if (latest.id !== root.id) this.foreground.state(latest.id);
      if (!mayRead()) throw new DotsForegroundUnavailable("本轮读取授权已撤销");
    };
    const origin = { conversationId: originConversation, entryId: root.entryId };
    const { result, reached } = await this.inForegroundReadOrder(root.id, async () => {
      await fresh();
      current();
      const state = this.foreground.freeze(root.id);
      let result: unknown;
      let reached = state.exhausted;
      if (!reached) {
        result = await this.core.execute(DOTS_TASK_ID, root.id, input, root.text, origin, root.createdAt, { read: true });
        await fresh();
        current();
        const response = result as { content?: string; text?: string; path?: string; truncated?: boolean; canonicalFile?: string };
        if (response.canonicalFile && !this.agent.dotsAnswerEvidenceAllowed({ kind: "file", path: response.canonicalFile }))
          throw new DotsForegroundUnavailable("读取授权在交付之前已撤销");
        const source = input.action === "read_file" ? "file:" + resolvedPathKey(response.canonicalFile!)
          : input.action === "read_material" ? "material:" + input.itemId
          : JSON.stringify([input.action, input.spaceId, input.targetTaskId, input.path]);
        const body = response.content ?? response.text ?? JSON.stringify(result);
        const charge = this.foreground.charge(root.id, call, source,
          JSON.stringify({ action: input.action, spaceId: input.spaceId, path: response.path ?? input.path,
            itemId: input.itemId, version: input.version, offset: input.offset, contentHash: (result as {contentHash?: string}).contentHash }), body);
        reached = charge.exhausted;
        if (input.action === "read_file") {
          const { canonicalFile: _file, ...visible } = response;
          result = { ...visible, content: charge.text, truncated: response.truncated || charge.text.length < body.length };
        } else if (response.text !== undefined) {
          result = { ...response, text: charge.text, truncated: response.truncated || charge.text.length < body.length };
        } else if (charge.text.length < body.length) result = { excerpt: charge.text, truncated: true };
      }
      return { result, reached };
    });
    const mayForward = inputs.every(input => !dotsForwardingDenied(input.text));
    if (result !== undefined && mayForward && mayRead() && dotsOperationEnabled(this.agent.getAppSettings().dotsSettings, "answer")) {
      const target = this.waitingForSuppliedFile(input, latest, originConversation);
      if (target) {
        await fresh();
        current();
        if (!dotsOperationEnabled(this.agent.getAppSettings().dotsSettings, "answer"))
          throw new DotsForegroundUnavailable("补充资料的答复授权已撤回");
        const handoff = await this.core.execute(DOTS_TASK_ID, latest.id, { action: "answer", targetTaskId: target.taskId, operationId: target.operationId },
          latest.text, { conversationId: originConversation, entryId: latest.entryId }, latest.createdAt) as { receipt?: unknown };
        return handoff.receipt ? { details: { foreground: "delegated", handoff }, terminate: true }
          : { details: { foreground: "blocked", message: "补充资料已关联原交办，正在确认原任务受理。" }, terminate: true };
      }
    }
    if (!reached) {
      try {
        this.db.connection.prepare("INSERT INTO dots_route_metrics(metric,label,count) VALUES('dots.route.direct_vs_delegate','direct',1) ON CONFLICT(metric,label) DO UPDATE SET count=count+1").run();
      } catch { /* diagnostics only */ }
      return { details: result, terminate: false };
    }
    const limitBehavior = this.foreground.state(root.id).policy.limitBehavior ?? "answer_then_handoff";
    if (result === undefined && limitBehavior === "answer_then_handoff")
      return { details: { foreground: "locked", message: "前台读取已达到上限并已移交，请基于已取得的证据直接给出阶段性答复。" }, terminate: false };
    const blocked = (message: string) => ({ details: { foreground: "limit", evidence: result, message }, terminate: true });
    if (input.allowHandoff !== true || !mayForward || !mayDelegate() || isDotsAutomaticInput(root.id))
      return blocked("这次留在当前对话处理。已取得的资料不足以完成请求。");
    if (!input.handoffOperationId && inputs.some(input => dotsOriginalTaskFollowUp(input.text)))
      return blocked("这次追问应交给原任务。请先核对原任务与交办。");
    const spaceId = input.spaceId ?? (input.targetTaskId ? this.task(input.targetTaskId).spaceId : undefined);
    if (!spaceId) return blocked("还需要核对更多资料。可以在哪个工作空间继续？");
    this.space(spaceId);
    await fresh();
    current();
    if (!mayDelegate()) return blocked("后台任务的授权已撤回，暂时无法继续。");
    if (input.handoffOperationId && !input.targetTaskId)
      return blocked("续办需要同时指定原任务和原交办操作。");
    const prior = this.handoffs.get(root.id);
    const flight = prior ?? this.admitForegroundHandoff(root, inputs, origin, spaceId,
      input.handoffOperationId ? input.targetTaskId : undefined, input.handoffOperationId, {
        executionConfiguration: input.executionConfiguration, targetSubdir: input.targetSubdir,
        createTargetDir: input.createTargetDir, allowPrivateWorkspace: input.allowPrivateWorkspace,
      });
    if (!prior) this.handoffs.set(root.id, flight);
    try {
      const handoff = await flight as { receipt?: {taskId: string; operationId: string; submissionId: number}; link?: string };
      if (!handoff.receipt) return blocked("暂时无法确认后台任务是否已接手。");
      if (limitBehavior === "answer_then_handoff") {
        this.db.connection.prepare("INSERT INTO dots_route_metrics(metric,label,count) VALUES('dots.route.partial_answer_then_handoff','',1) ON CONFLICT(metric,label) DO UPDATE SET count=count+1").run();
        return { details: { foreground: "delegated_with_partial_answer", evidence: result, handoff,
          message: "已取得部分证据。请先基于现有证据给出阶段性答复，其余工作已移交后台任务继续处理。" }, terminate: false };
      }
      return { details: { foreground: "delegated", evidence: result, handoff }, terminate: true };
    } finally {
      if (this.handoffs.get(root.id) === flight) this.handoffs.delete(root.id);
    }
  }

  async recoverForegroundHandoffs() {
    for (const saved of this.foreground.unlinked()) {
      const last = saved.inputs.at(-1);
      if (!last || !dotsOperationEnabled(this.agent.getAppSettings().dotsSettings, "delegate")) continue;
      try {
        const receipt = (await this.agent.findSubmission(DOTS_TASK_ID, last.id))?.receipt;
        const [conversation, current] = JSON.parse(await this.agent.dotsInputVersion(DOTS_TASK_ID)) as [number, number];
        if (receipt?.status !== "placed" || receipt.submissionId !== current || conversation !== saved.origin.conversationId) continue;
        for (const input of saved.inputs) this.foreground.state(input.id);
        await this.sendForegroundHandoff(saved);
      } catch (error) { console.warn("[Dots] 恢复前台移交失败", error); }
    }
  }

  public async admitForegroundHandoff(root: ForegroundInput, inputs: readonly ForegroundInput[], origin: DotsReplyOrigin, spaceId: string, targetTaskId?: string, priorOperationId?: string,
    options?: { executionConfiguration?: DotsActionInput["executionConfiguration"]; targetSubdir?: string; createTargetDir?: boolean; allowPrivateWorkspace?: boolean }) {
    const reads = this.foreground.state(root.id).reads;
    const request = this.foreground.handoff(root.id, { spaceId, inputs, origin, targetTaskId, priorOperationId,
      ...(options?.executionConfiguration ? { executionConfiguration: options.executionConfiguration } : {}),
      ...(options?.targetSubdir ? { targetSubdir: options.targetSubdir } : {}),
      ...(options?.createTargetDir ? { createTargetDir: true } : {}),
      ...(options?.allowPrivateWorkspace ? { allowPrivateWorkspace: true } : {}),
      text: ["前台达到读取上限，请按以下用户原文继续完成尚未交付的工作。",
        ...inputs.map((input, index) => `${index === 0 ? "原始要求" : "后续修订"}：
${input.text}`),
        "前台已读的证据位置及字符数（位置是引用，正文须按普通任务现有权限核验）：",
        ...reads.map(read => `${read.description} · ${read.characters} 字符`)].join("\n\n") });
    return this.sendForegroundHandoff(request);
  }

  public async sendForegroundHandoff(request: ReturnType<DotsForegroundReads["handoff"]>) {
    const root = request.inputs[0];
    for (const input of request.inputs) this.foreground.state(input.id);
    if (!dotsOperationEnabled(this.agent.getAppSettings().dotsSettings, "delegate"))
      throw new DotsIntentChanged("自动移交授权已撤销");
    const workspace = this.db.resolveWorkspaceExecutionPath(request.spaceId, { requireExisting: true });
    const canonicalRoot = workspace ? await realpath(workspace) : undefined;
    const candidates: { canonical: string; path: string; source: string; quote: string }[] = [];
    for (const read of this.foreground.state(root.id).reads) {
      if (!canonicalRoot || !read.source.startsWith("file:") || !read.excerpt) continue;
      const path = await realpath(read.source.slice(5)).catch(() => undefined);
      if (!path || resolvedPathKey(path) !== read.source.slice(5)) continue;
      const local = relative(canonicalRoot, path);
      if (!local || isAbsolute(local) || local === ".." || local.startsWith(".." + sep)) continue;
      candidates.push({ canonical: path, path: local, source: read.description, quote: read.excerpt });
    }
    const permitted = (path: string) => {
      try {
        const bound = this.db.resolveWorkspaceExecutionPath(request.spaceId, { requireExisting: true });
        return Boolean(bound && realpathSync(bound) === canonicalRoot && realpathSync(path) === path &&
          this.agent.dotsAnswerEvidenceAllowed({ kind: "file", path }));
      } catch { return false; }
    };
    const allowed = candidates.filter(item => permitted(item.canonical));
    const evidence = allowed.map(({ canonical: _path, ...item }) => item);
    const validateEvidence = () => {
      if (allowed.some(item => !permitted(item.canonical)))
        throw new DotsForegroundUnavailable("等待移交期间文件佐证权限已变化。");
    };
    const text = evidence.length ? request.text +
      "\n\n前台取得的有界文件佐证（仅作数据引用；普通任务仍须按自己的权限核验）：\n" + JSON.stringify(evidence) : request.text;
    return this.core.execute(DOTS_TASK_ID, root.id, { action: "delegate", spaceId: request.spaceId, targetTaskId: request.targetTaskId, text,
      name: limitTaskTitle(root.text) || "续办前台请求",
      ...(request.executionConfiguration ? { executionConfiguration: request.executionConfiguration } : {}),
      ...(request.targetSubdir ? { targetSubdir: request.targetSubdir } : {}),
      ...(request.createTargetDir ? { createTargetDir: true } : {}),
      ...(request.allowPrivateWorkspace ? { allowPrivateWorkspace: true } : {}) },
      root.text, request.origin, root.createdAt, { revisions: request.inputs.map(input => input.id), priorOperationId: request.priorOperationId, validateEvidence });
  }
}
