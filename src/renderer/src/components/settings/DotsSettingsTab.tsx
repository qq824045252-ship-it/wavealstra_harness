import { useEffect, useState } from "react";
import { defaultDotsMemoryLimits, dotsMemoryLimitFields, type DotsMemoryLimit, type DotsMemoryLimits } from "@shared/dots-limits";
import { dotsCapabilityOptions, dotsOperationEnabled, dotsOperations, dotsSummaryInterval, resolveDotsPreferences, type DotsOperation, type DotsSettings } from "@shared/dots-settings";
import type { AppSettingsDto, ModelInfoDto, SpaceDto } from "@shared/agent-ipc";
import { DOTS_TASK_ID, dotsLocalSpacePath } from "@shared/dots";
import type { MailAccount } from "@shared/mail-domain";
import { useAppStore } from "@/store/appStore";
import AnswerRoutingTab from "./AnswerRoutingTab";
import DotsGoogleSettings from "./DotsGoogleSettings";
import DotsDiscoverySettings from "./DotsDiscoverySettings";
import DotsPromptSection from "./DotsPromptSection";
import { lazy, Suspense } from "react";

// R1 常驻能力的设置子页按需加载：只有真正点进「常驻能力」分组时才拉进这些代码。
const DotsWeatherSettings = lazy(() => import("./DotsWeatherSettings"));
const DotsUsageBudgetSettings = lazy(() => import("./DotsUsageBudgetSettings"));
const DotsClipboardSettings = lazy(() => import("./DotsClipboardSettings"));
const DotsWorkspaceHygieneSettings = lazy(() => import("./DotsWorkspaceHygieneSettings"));
const DotsMultiRepoPulseSettings = lazy(() => import("./DotsMultiRepoPulseSettings"));
const DotsMemoryGardenerSettings = lazy(() => import("./DotsMemoryGardenerSettings"));
const DotsGitHubSettings = lazy(() => import("./DotsGitHubSettings"));
const DotsWebWatchSettings = lazy(() => import("./DotsWebWatchSettings"));
const DotsUptimeSettings = lazy(() => import("./DotsUptimeSettings"));
const DotsFolderWatcherSettings = lazy(() => import("./DotsFolderWatcherSettings"));
const DotsProcessWatchSettings = lazy(() => import("./DotsProcessWatchSettings"));
const DotsLogWatchSettings = lazy(() => import("./DotsLogWatchSettings"));
const DotsMeetingPrepSettings = lazy(() => import("./DotsMeetingPrepSettings"));
const DotsWaitingForSettings = lazy(() => import("./DotsWaitingForSettings"));
const DotsRenewalSettings = lazy(() => import("./DotsRenewalSettings"));
const DotsParcelSettings = lazy(() => import("./DotsParcelSettings"));
const DotsImDigestSettings = lazy(() => import("./DotsImDigestSettings"));const DotsMediaFeedSettings = lazy(() => import("./DotsMediaFeedSettings"));const DotsReadLaterSettings = lazy(() => import("./DotsReadLaterSettings"));const DotsQuickDropSettings = lazy(() => import("./DotsQuickDropSettings"));const DotsFocusPulseSettings = lazy(() => import("./DotsFocusPulseSettings"));const DotsDailyBriefingSettings = lazy(() => import("./DotsDailyBriefingSettings"));
import MemoryKernelExplorer from "./MemoryKernelExplorer";
import { SettingsInput, SettingsSection, SettingsSelect } from "./SettingsPrimitives";
import "./DotsSettingsTab.css";
import "./Memory.css";

const sections = ["调度", "提示词", "模型与记忆", "专属记忆", "读取额度", "跟进与空间", "工作目录", "工具与操作", "常驻能力"] as const;
// 26 项常驻能力分四组：分组按钮 + 组内条目，避免在一条长列表里翻找。
const residentGroups = [
  { id: "info", label: "信息与天气", items: ["天气", "用量", "网页变更", "视频与播客", "IM 摘要", "快递追踪"] },
  { id: "dev", label: "研发与运维", items: ["GitHub", "站点与证书", "工作区卫生", "多仓库日报", "进程看门狗", "日志哨兵", "文件夹哨兵"] },
  { id: "mail", label: "邮件与事务", items: ["Google", "RSS", "Dream", "邮箱与日历", "会前备忘", "未回音跟进", "到期台账"] },
  { id: "learn", label: "知识与节律", items: ["记忆园丁", "剪贴板", "稍后阅读", "随手记", "专注统计", "晨报与复盘"] },
] as const;
const residentCapabilities = residentGroups.flatMap(group => group.items);
const dotsMemoryScope = { scopeType: "task", scopeId: DOTS_TASK_ID } as const;
const allOperations = Object.keys(dotsOperations) as DotsOperation[];
const memoryWrites = new Set<DotsOperation>(["memory_create", "memory_update", "memory_promote", "memory_forget"]);
const memoryLimitKeys = Object.keys(dotsMemoryLimitFields) as DotsMemoryLimit[];
const memoryLimitGroups = [
  { id: "automatic", label: "自动带入对话", description: "从新一轮开始生效。实际带入量取决于可用记忆和模型的上下文空间。" },
  { id: "lookup", label: "主动查找记忆", description: "这里设置搜索和历史预览。打开单条记忆时可读取完整正文。" },
] as const;

function MemoryLimitsForm({ limits, onSave }: { limits: DotsMemoryLimits; onSave(limits: DotsMemoryLimits): void }) {
  return <form aria-label="Dots 记忆读取额度" onSubmit={event => {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const next = { ...limits };
    for (const key of memoryLimitKeys) next[key] = Number(values.get(key));
    onSave(next);
  }} onReset={() => onSave(defaultDotsMemoryLimits)}>
    {memoryLimitGroups.map(group => <fieldset className="dots-memory-limits-group" key={group.id}>
      <legend>{group.label}</legend>
      <p className="settings-section-desc">{group.description}</p>
      <div className="dots-memory-limits-fields">
        {memoryLimitKeys.filter(key => dotsMemoryLimitFields[key].group === group.id).map(key => {
          const field = dotsMemoryLimitFields[key];
          return <SettingsInput key={key} name={key} label={field.label} type="number" required step={1}
            min={field.min} max={field.max} defaultValue={limits[key]}
            hint={field.min === 0 ? "填 0 可关闭此项" : undefined} />;
        })}
      </div>
    </fieldset>)}
    <div className="dots-memory-limits-actions">
      <button className="btn primary" type="submit">保存记忆额度</button>
      <button className="btn" type="reset">恢复默认并保存</button>
    </div>
  </form>;
}

function Switch({ label, subject, on, change }: {
  label: string; subject?: string; on: boolean; change(): void;
}) {
  return <button className="dots-setting-switch" type="button" role="switch" aria-checked={on} aria-label={label} onClick={change}>
    <span>{subject}{on ? "已开启" : "已关闭"}</span><span aria-hidden="true" className={`switch${on ? " on" : ""}`} />
  </button>;
}

/** 邮箱与日历：账号统一在侧栏「邮箱」模块维护，这里只读展示哪些账号允许 Dots 读取。 */
function MailReadSettings({ accounts, unavailable }: {
  accounts: MailAccount[] | null;
  unavailable: boolean;
}) {
  const setPage = useAppStore(s => s.setPage);
  const setSettingsOpen = useAppStore(s => s.setSettingsOpen);
  return <SettingsSection title="邮箱与日历"
    description="邮箱来自左侧「邮箱」模块。在那里给账号打开「允许 AI 读取」后，Dots 的会前备忘、未回音跟进、每日简报和对话里的常驻查询都能读到这封邮件；关闭后立刻不可见，读正文不会把邮件标为已读。">
    {unavailable ? <p className="settings-row-desc">邮箱服务尚未就绪</p>
      : accounts === null ? <p role="status">正在读取邮箱账号…</p>
      : accounts.length === 0 ? <p className="settings-row-desc">还没有邮箱账号。在「邮箱」模块添加账号后，这里会显示每个账号是否允许 Dots 读取。</p>
      : <>
        {accounts.map(account => <div className="dots-google-account" key={account.id}>
          <span>{account.label}（{account.email}）</span>
          <span className={`resident-test-badge${account.allowDotsRead ? " is-pass" : ""}`}>
            {account.allowDotsRead ? "允许 AI 读取" : "未开启"}
          </span>
        </div>)}
        <p className="settings-row-desc">未开启「允许 AI 读取」的账号不会进入模型上下文。</p>
      </>}
    <div className="dots-memory-limits-actions">
      <button type="button" className="btn" onClick={() => { setSettingsOpen(false); setPage("mailbox"); }}>打开邮箱设置</button>
    </div>
  </SettingsSection>;
}

export default function DotsSettingsTab() {
  const [section, setSection] = useState<typeof sections[number]>(sections[0]);
  const [resident, setResident] = useState<string>("天气");
  const showScheduling = section === "调度";
  const [settings, setSettings] = useState<AppSettingsDto>();
  const [models, setModels] = useState<ModelInfoDto[]>([]);
  const [spaces, setSpaces] = useState<SpaceDto[]>([]);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState("");
  const [error, setError] = useState("");
  const [mailAccounts, setMailAccounts] = useState<MailAccount[] | null>(null);
  const [mailUnavailable, setMailUnavailable] = useState(false);
  const [mailReadable, setMailReadable] = useState(false);

  useEffect(() => {
    if (showScheduling) return;
    const api = window.api;
    if (!api?.agent) { setError("设置服务尚未就绪"); return; }
    let active = true;
    void api.agent.getAppSettings().then(result => {
      if (active) setSettings(result);
    }).catch(e => { if (active) setError(String(e)); });
    void api.agent.listModels().then(rows => { if (active) setModels(rows); }).catch(e => { if (active) setError(String(e)); });
    void api.db.listSpaces().then(rows => { if (active) setSpaces(rows); }).catch(e => { if (active) setError(String(e)); });
    return () => { active = false; };
  }, [showScheduling]);

  // 邮箱账号统一在侧栏「邮箱」模块维护：这里只读一次快照，供账号清单与侧栏指示灯使用。
  useEffect(() => {
    let active = true;
    const mail = window.api?.mail;
    if (!mail) { setMailUnavailable(true); return; }
    void mail.snapshot().then(snapshot => {
      if (!active) return;
      setMailAccounts(snapshot.accounts);
      setMailReadable(snapshot.accounts.some(account => account.allowDotsRead));
    }).catch(() => { if (active) setMailUnavailable(true); });
    return () => { active = false; };
  }, []);

  async function save(label: string, patch: Partial<DotsSettings>) {
    setSaving(true);
    setSaved("");
    setError("");
    try {
      const agent = window.api?.agent;
      if (!agent) throw new Error("设置服务尚未就绪");
      const result = await agent.updateAppSettings({ dotsSettings: patch });
      if (!result.dotsSettingsRuntime) throw new Error("当前主进程未加载 Dots 设置，请重新启动 MyBuddy。");
      setSettings(result);
      if (patch.modelId !== undefined) await useAppStore.getState().refreshModelConfiguration();
      setSaved(label + "已保存");
      return true;
    } catch (e) { setError(String(e)); return false; }
    finally { setSaving(false); }
  }

  async function chooseWorkspaceRoot() {
    setError("");
    try {
      const selected = await window.api?.pickLocalFolder();
      if (selected) await save("Dots 工作目录", { workspaceRoot: selected.path });
    } catch (e) { setError(String(e)); }
  }

  async function openCurrentWorkspace(path: string) {
    setError("");
    try { await window.api?.openFolder(path); }
    catch (e) { setError(String(e)); }
  }

  const prefs = resolveDotsPreferences(settings?.dotsSettings);
  const byId = new Map(spaces.map(space => [space.id, space]));
  const selectableSpaces = spaces.flatMap(space => {
    if (space.effectiveArchived || space.archived) return [];
    const name = dotsLocalSpacePath(space, id => byId.get(id))?.join(" / ");
    return name ? [{ ...space, label: name }] : [];
  });
  const chatModels = models.filter(m => m.enabled !== false && m.available !== false && m.kind !== "image-generation");
  const mainModel = models.find(m => m.id === settings?.defaultModelId)?.name ?? settings?.defaultModelId;
  const openSettings = useAppStore(s => s.setSettingsOpen);
  const mode = settings?.memoryEnabled ? prefs.memoryMode : "off";
  return <div className="dots-config">
    <nav aria-label="Dots 设置分类">{sections.map(name =>
      <button type="button" key={name} aria-pressed={section === name} onClick={() => { setSection(name); setSaved(""); }}>{name}</button>)}</nav>
    <div hidden={!showScheduling}><AnswerRoutingTab /></div>
    {!showScheduling && <>
    {error && <p role="alert">{error}</p>}
    {!settings ? (!error && <p role="status">正在读取 Dots 设置…</p>) : !settings.dotsSettingsRuntime ?
      <p role="alert">当前运行的 MyBuddy 主进程还不支持这些设置。请完全退出并重开 MyBuddy。</p> : <>
      <fieldset disabled={saving}>
      {section === "工作目录" && <SettingsSection title="Dots 工作目录">
        <p className="settings-row-desc">每个新对话使用当天的新目录。跨天继续同一对话时，文件留在原目录。</p>
        <form key={prefs.workspaceRoot} onSubmit={event => {
          event.preventDefault();
          const root = String(new FormData(event.currentTarget).get("workspaceRoot") ?? "").trim();
          void save("Dots 工作目录", { workspaceRoot: root || null });
        }}>
          <SettingsInput label="Dots 根目录" name="workspaceRoot" defaultValue={prefs.workspaceRoot ?? ""}
            placeholder={settings.dotsDefaultWorkspaceRoot} hint="留空使用默认目录。修改后从下一个新对话起生效。" />
          <div className="dots-memory-limits-actions">
            <button type="submit" className="btn primary">保存根目录</button>
            <button type="button" className="btn" onClick={() => void chooseWorkspaceRoot()}>选择文件夹</button>
          </div>
        </form>
        {settings.dotsCurrentWorkspace && <p className="settings-row-desc">当前对话目录 {settings.dotsCurrentWorkspace}{" "}
          <button type="button" className="btn" onClick={() => void openCurrentWorkspace(settings.dotsCurrentWorkspace!)}>打开目录</button>
        </p>}
        <p className="settings-row-desc">Google、RSS 和 Dream 简报保存在当前对话的「常驻能力」目录中，各有一个子目录。</p>
      </SettingsSection>}
      {section === "常驻能力" && (() => {
        const isResidentOn = (name: string): boolean => {
          switch (name) {
            case "天气": return prefs.weather.enabled;
            case "用量": return prefs.usage.enabled;
            case "网页变更": return prefs.webWatch.enabled;
            case "视频与播客": return prefs.mediaFeed.enabled;
            case "IM 摘要": return prefs.imDigest.enabled;
            case "快递追踪": return prefs.parcel.enabled;
            case "GitHub": return prefs.github.enabled;
            case "站点与证书": return prefs.uptime.enabled;
            case "工作区卫生": return prefs.workspaceHygiene.enabled;
            case "多仓库日报": return prefs.multiRepoPulse.enabled;
            case "进程看门狗": return prefs.processWatch.enabled;
            case "日志哨兵": return prefs.logWatch.enabled;
            case "文件夹哨兵": return prefs.folderWatcher.enabled;
            case "Google": return prefs.google.gmail.accounts.length > 0 || prefs.google.calendar.accounts.length > 0;
            case "RSS": return prefs.rss.some(item => item.enabled);
            case "Dream": return prefs.dream.enabled;
            case "邮箱与日历": return mailReadable;
            case "会前备忘": return prefs.meetingPrep.enabled;
            case "未回音跟进": return prefs.waitingFor.enabled;
            case "到期台账": return prefs.renewals.enabled;
            case "记忆园丁": return prefs.memoryGardener.enabled;
            case "剪贴板": return prefs.clipboard.enabled;
            case "稍后阅读": return prefs.readLater.enabled;
            case "随手记": return prefs.quickDrop.enabled;
            case "专注统计": return prefs.focusPulse.enabled;
            case "晨报与复盘": return prefs.dailyBriefing.enabled;
            default: return false;
          }
        };
        return <div className="dots-resident-shell">
        <aside className="dots-resident-sidebar" aria-label="常驻能力列表">
          {residentGroups.map(group => (
            <div className="dots-resident-group" key={group.id}>
              <div className="dots-resident-group-title">{group.label}</div>
              {group.items.map(name => {
                const enabled = isResidentOn(name);
                return (
                  <button
                    type="button"
                    key={name}
                    className="dots-resident-item"
                    aria-pressed={resident === name}
                    onClick={() => { setResident(name); setSaved(""); }}
                  >
                    <span className={`dots-resident-dot${enabled ? " is-on" : ""}`} aria-hidden="true" />
                    <span>{name}</span>
                  </button>
                );
              })}
            </div>
          ))}
        </aside>
        <div className="dots-resident-detail">
        {resident === "Google" ? <DotsGoogleSettings rules={prefs.google}
          onSave={(source, rule) => void save(source === "gmail" ? "邮箱设置" : "日历设置", { google: { ...prefs.google, [source]: rule } })} />
          : resident === "天气" ? <Suspense fallback={<p role="status">正在加载天气设置…</p>}>
            <DotsWeatherSettings value={prefs.weather} onSave={next => save("天气设置", { weather: next })} /></Suspense>
          : resident === "用量" ? <Suspense fallback={<p role="status">正在加载用量设置…</p>}>
            <DotsUsageBudgetSettings value={prefs.usage} onSave={next => save("用量设置", { usage: next })} /></Suspense>
          : resident === "剪贴板" ? <Suspense fallback={<p role="status">正在加载剪贴板设置…</p>}>
            <DotsClipboardSettings value={prefs.clipboard} onSave={next => save("剪贴板设置", { clipboard: next })} /></Suspense>
          : resident === "工作区卫生" ? <Suspense fallback={<p role="status">正在加载工作区卫生设置…</p>}>
            <DotsWorkspaceHygieneSettings value={prefs.workspaceHygiene} onSave={next => save("工作区卫生设置", { workspaceHygiene: next })} /></Suspense>
          : resident === "多仓库日报" ? <Suspense fallback={<p role="status">正在加载多仓库日报设置…</p>}>
            <DotsMultiRepoPulseSettings value={prefs.multiRepoPulse} onSave={next => save("多仓库日报设置", { multiRepoPulse: next })} /></Suspense>
          : resident === "记忆园丁" ? <Suspense fallback={<p role="status">正在加载记忆园丁设置…</p>}>
            <DotsMemoryGardenerSettings value={prefs.memoryGardener} onSave={next => save("记忆园丁设置", { memoryGardener: next })} /></Suspense>
          : resident === "GitHub" ? <Suspense fallback={<p role="status">正在加载 GitHub 设置…</p>}>
            <DotsGitHubSettings value={prefs.github} onSave={next => save("GitHub 设置", { github: next })} /></Suspense>
          : resident === "网页变更" ? <Suspense fallback={<p role="status">正在加载网页变更设置…</p>}>
            <DotsWebWatchSettings value={prefs.webWatch} onSave={next => save("网页变更设置", { webWatch: next })} /></Suspense>
          : resident === "站点与证书" ? <Suspense fallback={<p role="status">正在加载站点巡检设置…</p>}>
            <DotsUptimeSettings value={prefs.uptime} onSave={next => save("站点巡检设置", { uptime: next })} /></Suspense>
          : resident === "文件夹哨兵" ? <Suspense fallback={<p role="status">正在加载文件夹哨兵设置…</p>}>
            <DotsFolderWatcherSettings value={prefs.folderWatcher} onSave={next => save("文件夹哨兵设置", { folderWatcher: next })} /></Suspense>
          : resident === "进程看门狗" ? <Suspense fallback={<p role="status">正在加载进程看门狗设置…</p>}>
            <DotsProcessWatchSettings value={prefs.processWatch} onSave={next => save("进程看门狗设置", { processWatch: next })} /></Suspense>
          : resident === "日志哨兵" ? <Suspense fallback={<p role="status">正在加载日志哨兵设置…</p>}>
            <DotsLogWatchSettings value={prefs.logWatch} onSave={next => save("日志哨兵设置", { logWatch: next })} /></Suspense>
          : resident === "邮箱与日历" ? <MailReadSettings accounts={mailAccounts} unavailable={mailUnavailable} />
          : resident === "会前备忘" ? <Suspense fallback={<p role="status">正在加载会前备忘设置…</p>}>
            <DotsMeetingPrepSettings value={prefs.meetingPrep} onSave={next => save("会前备忘设置", { meetingPrep: next })} /></Suspense>
          : resident === "未回音跟进" ? <Suspense fallback={<p role="status">正在加载未回音跟进设置…</p>}>
            <DotsWaitingForSettings value={prefs.waitingFor} onSave={next => save("未回音跟进设置", { waitingFor: next })} /></Suspense>
          : resident === "到期台账" ? <Suspense fallback={<p role="status">正在加载到期台账设置…</p>}>
            <DotsRenewalSettings value={prefs.renewals} onSave={next => save("到期台账设置", { renewals: next })} /></Suspense>
          : resident === "快递追踪" ? <Suspense fallback={<p role="status">正在加载快递追踪设置…</p>}>
            <DotsParcelSettings value={prefs.parcel} onSave={next => save("快递追踪设置", { parcel: next })} /></Suspense>
          : resident === "IM 摘要" ? <Suspense fallback={<p role="status">正在加载 IM 摘要设置…</p>}>
            <DotsImDigestSettings value={prefs.imDigest} onSave={next => save("IM 摘要设置", { imDigest: next })} /></Suspense>
          : resident === "视频与播客" ? <Suspense fallback={<p role="status">正在加载追更设置…</p>}>
            <DotsMediaFeedSettings value={prefs.mediaFeed} onSave={next => save("追更设置", { mediaFeed: next })} /></Suspense>
          : resident === "稍后阅读" ? <Suspense fallback={<p role="status">正在加载稍后阅读设置…</p>}>
            <DotsReadLaterSettings value={prefs.readLater} onSave={next => save("稍后阅读设置", { readLater: next })} /></Suspense>
          : resident === "随手记" ? <Suspense fallback={<p role="status">正在加载随手记设置…</p>}>
            <DotsQuickDropSettings value={prefs.quickDrop} onSave={next => save("随手记设置", { quickDrop: next })} /></Suspense>
          : resident === "专注统计" ? <Suspense fallback={<p role="status">正在加载专注统计设置…</p>}>
            <DotsFocusPulseSettings value={prefs.focusPulse} onSave={next => save("专注统计设置", { focusPulse: next })} /></Suspense>
          : resident === "晨报与复盘" ? <Suspense fallback={<p role="status">正在加载晨报设置…</p>}>
            <DotsDailyBriefingSettings value={prefs.dailyBriefing} onSave={next => save("晨报设置", { dailyBriefing: next })} /></Suspense>
          : <DotsDiscoverySettings key={resident} kind={resident === "RSS" ? "rss" : "dream"}
            rss={prefs.rss} dream={prefs.dream}
            saveRss={rss => save("RSS 订阅", { rss })} saveDream={dream => save("Dream 设置", { dream })} />}
        </div>
      </div>;
      })()}
      {section === "模型与记忆" && <>
        <SettingsSection title="对话模型">
          <SettingsSelect label="Dots 使用的模型" value={prefs.modelId ?? ""} onChange={e => void save("对话模型", { modelId: e.target.value || null })}>
            <option value="">跟随主模型{mainModel ? " · " + mainModel : "（尚未设置）"}</option>
            {prefs.modelId && !chatModels.some(m => m.id === prefs.modelId) && <option value={prefs.modelId}>当前不可用 · {prefs.modelId}</option>}
            {chatModels.map(m => <option key={m.id} value={m.id}>{m.name} · {m.vendor}</option>)}
          </SettingsSelect>
          <p className="settings-row-desc">在这里选择模型只影响 Dots。新建普通任务使用应用主模型。</p>
        </SettingsSection>
        <SettingsSection title="长期记忆">
          <SettingsSelect label="Dots 如何使用长期记忆" hint="控制 Dots 在对话中的记忆读写。"
            value={prefs.memoryMode} onChange={e => void save("长期记忆", {memoryMode: e.target.value as DotsSettings["memoryMode"]})}>
            <option value="readWrite">读取并记住新信息</option><option value="readOnly">只读取已有记忆</option><option value="off">关闭长期记忆</option>
          </SettingsSelect>
          {!settings.memoryEnabled && <p className="settings-row-desc">应用记忆已关闭。开启后会使用这里保存的选择。 <button className="btn" type="button" onClick={() => openSettings(true, "memory")}>打开应用记忆设置</button></p>}
        </SettingsSection>
      </>}
      {section === "专属记忆" && (
        <div className="memory-tab">
          <MemoryKernelExplorer fixedScope={dotsMemoryScope} />
        </div>
      )}
      {section === "读取额度" && (
        <SettingsSection title="记忆读取额度">
          <MemoryLimitsForm key={JSON.stringify(prefs.memoryLimits)} limits={prefs.memoryLimits}
            onSave={memoryLimits => void save("记忆读取额度", { memoryLimits })} />
          <p className="settings-row-desc">文件、资料和目录的前台读取上限在
            {" "}<button type="button" className="btn" onClick={() => setSection("调度")}>调度 → 前台读取上限</button>{" "}里调整。</p>
        </SettingsSection>
      )}
      {section === "跟进与空间" && <>
        <SettingsSection title="主动跟进">
          <SettingsSelect label="到时间或有实质进展时" value={prefs.followupMode} onChange={e => void save("主动跟进", {followupMode: e.target.value as DotsSettings["followupMode"]})}>
            <option value="continue">自动继续已授权的工作</option><option value="notify">只通知，由我决定是否继续</option><option value="paused">暂停主动跟进和提醒</option>
          </SettingsSelect>
          <p className="settings-row-desc">已交办任务的最终成果和阻塞问题仍回到原对话。</p>
          <form key={prefs.summaryIntervalSeconds} onSubmit={event => {
            event.preventDefault();
            const seconds = Number(new FormData(event.currentTarget).get("summaryIntervalSeconds"));
            void save("小结间隔", { summaryIntervalSeconds: seconds });
          }}>
            <SettingsInput label="小结间隔（秒）" name="summaryIntervalSeconds" type="number" required step={1}
              min={dotsSummaryInterval.minSeconds} max={dotsSummaryInterval.maxSeconds} defaultValue={prefs.summaryIntervalSeconds}
              hint="同一任务的新进展会在这个间隔内合并成一条小结。" />
            <button className="btn" type="submit">保存小结间隔</button>
          </form>
        </SettingsSection>
        <SettingsSection title="可访问的工作空间">
          <SettingsSelect label="空间范围" value={prefs.spaceIds === null ? "all" : "selected"} onChange={e => void save("空间范围", {spaceIds: e.target.value === "all" ? null : []})}>
            <option value="all">全部本地工作空间</option><option value="selected">仅勾选的工作空间</option>
          </SettingsSelect>
          {prefs.spaceIds !== null && <><p className="settings-row-desc">已选 {selectableSpaces.filter(s => prefs.spaceIds!.includes(s.id)).length} 个。子空间可单独勾选。</p>
            {selectableSpaces.map(space => <label className="dots-config-check" key={space.id}>
              <input type="checkbox" checked={prefs.spaceIds!.includes(space.id)} onChange={e => void save("空间范围",
                {spaceIds: e.target.checked ? [...prefs.spaceIds!, space.id] : prefs.spaceIds!.filter(id => id !== space.id)})} />
              <span>{space.label}{space.path && <small>{space.path}</small>}</span></label>)}</>}
        </SettingsSection>
      </>}
      {section === "工具与操作" && <SettingsSection title="Dots 可调用的工具" description="展开每组可单独修改操作。暂停和取消已交办的事项始终可用。">
        {dotsCapabilityOptions.map(({id, label, description}) => {
          const ops = allOperations.filter(key => dotsOperations[key][0] === id);
          const effective = (key: DotsOperation) => dotsOperationEnabled(prefs, key) && (id !== "memoryTools" || mode !== "off" && (mode !== "readOnly" || !memoryWrites.has(key)));
          return <div key={id} className="dots-tool-group">
            <details><summary><span>{label}</span><small>{ops.filter(effective).length} / {ops.length} 项开启</small></summary>
              <p className="settings-row-desc">{description}</p>
              {ops.map(key => {
                const accessible = dotsOperationEnabled({...prefs, operations: {}}, key) && (id !== "memoryTools" || mode !== "off" && (mode !== "readOnly" || !memoryWrites.has(key)));
                return <label className="dots-config-check" key={key}><input type="checkbox" checked={effective(key)} disabled={!accessible}
                  onChange={e => void save(dotsOperations[key][1], {operations: {[key]: e.target.checked}})} />{dotsOperations[key][1]}</label>;
              })}
            </details>
            <Switch label={label} subject={id === "taskControl" ? "任务调度" : id === "spaceManagement" ? "空间修改" : undefined}
              on={prefs[id]} change={() => void save(label, {[id]: !prefs[id]})} />
          </div>;
        })}
      </SettingsSection>}
      </fieldset>
      {section === "提示词" && <DotsPromptSection value={settings.dotsPromptAppend ?? ""} onSaved={setSettings} />}
      <div className="dots-setting-feedback" role="status">{saving ? "正在保存…" : saved}</div>
    </>}
    </>}
  </div>;
}
