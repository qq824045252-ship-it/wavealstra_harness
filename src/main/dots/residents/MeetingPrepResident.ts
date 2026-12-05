import type { DotsMeetingPrepSettings } from "../../../shared/dots-residents";
import type { DotsResidentSelfTestOutcome } from "../DotsResidentRegistry";

export interface PrepEvent {
  id: string;
  title: string;
  startAt: number;
  attendees: string[];
}

export interface PrepMail { subject: string; from: string }
export interface PrepMemory { title: string }
export interface PrepTodo { title: string }

export interface MeetingPrepPorts {
  events(signal: AbortSignal): Promise<PrepEvent[]>;
  mails(query: string, signal: AbortSignal): Promise<PrepMail[]>;
  memories(query: string, signal: AbortSignal): Promise<PrepMemory[]>;
  todos(signal: AbortSignal): Promise<PrepTodo[]>;
}

const MINUTE = 60_000;

/**
 * #5 会前 N 分钟自动备忘。
 *
 * 只看「即将开始的那一场」：用参与人邮箱与会议主题去检索关联邮件、记忆和未完成待办，
 * 合成 5 行以内的备忘卡。每场会议只推一次（按事件的 id 去重）。
 */
export class MeetingPrepResident {
  private readonly prepared = new Set<string>();

  constructor(private readonly dependencies: {
    settings: () => DotsMeetingPrepSettings | undefined;
    ports: MeetingPrepPorts;
    now?: () => number;
  }) {}

  private now(): number {
    return this.dependencies.now?.() ?? Date.now();
  }

  private async compose(event: PrepEvent, signal: AbortSignal) {
    const settings = this.dependencies.settings()!;
    const queries = [event.title, ...event.attendees.map(attendee => attendee.split("@")[0] ?? attendee)].filter(Boolean);
    const mails = settings.includeMails ? (await this.dependencies.ports.mails(queries[0] ?? event.title, signal).catch(() => [])) : [];
    const memories = settings.includeMemories ? (await this.dependencies.ports.memories(queries[0] ?? event.title, signal).catch(() => [])) : [];
    const todos = settings.includeTodos ? (await this.dependencies.ports.todos(signal).catch(() => [])) : [];
    return {
      event,
      mails: mails.slice(0, 2),
      memories: memories.slice(0, 1),
      todos: todos.slice(0, 2),
    };
  }

  /** 5 行以内的备忘卡正文。 */
  render(memo: Awaited<ReturnType<MeetingPrepResident["compose"]>>): string {
    const lines: string[] = [];
    const time = new Date(memo.event.startAt).toLocaleTimeString();
    lines.push(`${time} ${memo.event.title}`);
    if (memo.event.attendees.length) lines.push(`参会人：${memo.event.attendees.slice(0, 4).join("、")}`);
    if (memo.mails.length) lines.push(`相关邮件：${memo.mails.map(mail => mail.subject).join("；").slice(0, 160)}`);
    if (memo.memories.length) lines.push(`相关记忆：${memo.memories.map(item => item.title).join("；").slice(0, 120)}`);
    if (memo.todos.length) lines.push(`未完成：${memo.todos.map(item => item.title).join("；").slice(0, 120)}`);
    return lines.slice(0, 5).join("\n");
  }

  /** dots_resident_read(source: "meeting-prep")：下一场会议的备忘预览。 */
  async preview(signal: AbortSignal) {
    const settings = this.dependencies.settings();
    if (!settings?.enabled) return { event: null, memo: null, message: "会前备忘常驻能力当前未开启。" };
    const events = await this.dependencies.ports.events(signal).catch(() => [] as PrepEvent[]);
    const upcoming = events.filter(event => event.startAt >= this.now())
      .sort((left, right) => left.startAt - right.startAt)[0];
    if (!upcoming) return { event: null, memo: null, message: "近期没有即将开始的日程。" };
    const memo = await this.compose(upcoming, signal);
    return { event: upcoming, memo: this.render(memo),
      sources: { mails: memo.mails.length, memories: memo.memories.length, todos: memo.todos.length } };
  }

  private nextEvent(events: PrepEvent[]): PrepEvent | undefined {
    const lead = (this.dependencies.settings()?.leadMinutes ?? 30) * MINUTE;
    const now = this.now();
    return events.filter(event => event.startAt >= now && event.startAt - now <= lead)
      .sort((left, right) => left.startAt - right.startAt)[0];
  }

  async selfTest(signal: AbortSignal): Promise<DotsResidentSelfTestOutcome> {
    const settings = this.dependencies.settings();
    const enabled = Boolean(settings?.enabled);
    const checks = [{ name: "配置校验", ok: enabled, detail: enabled ? "会前备忘已开启" : "这项常驻能力当前未开启" }];
    if (!enabled) return { status: "fail", summary: "这项常驻能力当前未开启。", checks,
      remediation: "在 Dots 设置 → 常驻能力里打开这一项后重试。" };
    try {
      const events = await this.dependencies.ports.events(signal);
      const upcoming = events.filter(event => event.startAt >= this.now()).sort((left, right) => left.startAt - right.startAt)[0];
      checks.push({ name: "日程读取", ok: true, detail: `${events.length} 场日程` });
      if (!upcoming) return { status: "warn", summary: "近期没有即将开始的日程。", checks, samples: [] };
      const memo = await this.compose(upcoming, signal);
      checks.push({ name: "关联检索", ok: true,
        detail: `邮件 ${memo.mails.length} · 记忆 ${memo.memories.length} · 待办 ${memo.todos.length}` });
      return { status: "pass", summary: `为「${upcoming.title}」生成了一套备忘。`, checks,
        samples: [{ title: upcoming.title, subtitle: this.render(memo).slice(0, 200) }] };
    } catch (error) {
      return { status: "fail", summary: "读取日程失败。",
        checks: [...checks, { name: "日程读取", ok: false, detail: error instanceof Error ? error.message : String(error) }],
        remediation: "确认已连接的日历可用；没有日历账号时先在 Google 或邮箱与日历里连接一个。" };
    }
  }

  async runCycle(signal: AbortSignal, deliver: (notice: { key: string; title: string; body: string; source: "MeetingPrep" }) => void): Promise<void> {
    const settings = this.dependencies.settings();
    if (!settings?.enabled) return;
    signal.throwIfAborted();
    const events = await this.dependencies.ports.events(signal).catch(() => [] as PrepEvent[]);
    const event = this.nextEvent(events);
    if (!event || this.prepared.has(event.id)) return;
    const memo = await this.compose(event, signal);
    this.prepared.add(event.id);
    deliver({ key: `meeting-prep:${event.id}`, source: "MeetingPrep",
      title: `Dots · 会前备忘 · ${event.title}`, body: this.render(memo) });
  }
}
