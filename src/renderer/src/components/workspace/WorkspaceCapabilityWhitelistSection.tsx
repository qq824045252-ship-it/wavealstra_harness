import { useEffect, useMemo, useState } from "react";
import type { McpServerDto, SkillDto } from "@shared/agent-ipc";
import type { CapabilityWhitelistDto } from "@shared/workspace-capability-whitelist";
import { IconSearch } from "@/components/common/icons";
import "./WorkspaceCapabilityWhitelistSection.css";

const UNRESTRICTED: CapabilityWhitelistDto = { enabledSkills: null, enabledMcpProviders: null };

interface WhitelistItem {
  id: string;
  name: string;
  detail: string;
}

type Kind = "skills" | "mcp";

function includesCaseInsensitive(list: readonly string[] | null, id: string): boolean {
  return Boolean(list?.some(item => item.toLowerCase() === id.toLowerCase()));
}

function withoutId(list: readonly string[], id: string): string[] {
  return list.filter(item => item.toLowerCase() !== id.toLowerCase());
}

function whitelistKey(value: CapabilityWhitelistDto | null): string {
  if (!value) return "";
  return JSON.stringify({
    skills: value.enabledSkills === null ? null : [...value.enabledSkills].sort(),
    mcp: value.enabledMcpProviders === null ? null : [...value.enabledMcpProviders].sort(),
  });
}

/**
 * Workspace-level Skill / MCP allowlists. null keeps the global enabled set;
 * an explicit array intersects with it for tasks in this workspace.
 */
export default function WorkspaceCapabilityWhitelistSection({ workspaceId }: { workspaceId: string }): React.JSX.Element {
  const [whitelist, setWhitelist] = useState<CapabilityWhitelistDto | null>(null);
  const [savedWhitelist, setSavedWhitelist] = useState<CapabilityWhitelistDto | null>(null);
  const [skills, setSkills] = useState<SkillDto[]>([]);
  const [servers, setServers] = useState<McpServerDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [skillQuery, setSkillQuery] = useState("");
  const [mcpQuery, setMcpQuery] = useState("");

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setMessage(null);
    setSkillQuery("");
    setMcpQuery("");
    Promise.all([
      window.api?.workspace?.capabilityWhitelist?.get(workspaceId) ?? Promise.resolve(UNRESTRICTED),
      window.api?.agent?.listSkills?.() ?? Promise.resolve([] as SkillDto[]),
      window.api?.mcp?.listServers?.() ?? Promise.resolve([] as McpServerDto[]),
    ]).then(([loaded, skillList, serverList]) => {
      if (cancelled) return;
      const next = loaded ?? UNRESTRICTED;
      setWhitelist(next);
      setSavedWhitelist(next);
      setSkills(skillList.filter(skill => skill.installed && skill.enabled));
      setServers(serverList.filter(server => server.installed && !server.disabled));
    }).catch((cause: unknown) => {
      if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
    }).finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [workspaceId]);

  const sortedSkills = useMemo<WhitelistItem[]>(() => [...skills]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(skill => ({ id: skill.id, name: skill.name || skill.id, detail: skill.id })), [skills]);
  const sortedServers = useMemo<WhitelistItem[]>(() => [...servers]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(server => ({ id: server.name, name: server.name, detail: server.endpoint })), [servers]);
  const dirty = whitelist !== null && savedWhitelist !== null && whitelistKey(whitelist) !== whitelistKey(savedWhitelist);

  if (loading) {
    return <section className="workspace-capability-whitelist" aria-busy="true">
      <header className="capability-whitelist-header">
        <div>
          <h2>能力白名单</h2>
          <p>不限制时沿用全局已启用的 Skill 与 MCP；设置后仅放行白名单与全局启用集合的交集。Dots 不受此设置影响。</p>
        </div>
        <span className="capability-scope-badge">仅本工作区</span>
      </header>
      <div className="capability-state" role="status">正在读取能力白名单…</div>
    </section>;
  }
  if (!whitelist) {
    return <section className="workspace-capability-whitelist">
      <header className="capability-whitelist-header">
        <div>
          <h2>能力白名单</h2>
          <p>不限制时沿用全局已启用的 Skill 与 MCP；设置后仅放行白名单与全局启用集合的交集。Dots 不受此设置影响。</p>
        </div>
        <span className="capability-scope-badge">仅本工作区</span>
      </header>
      <div className="capability-alert" role="alert">{error ?? "无法读取能力白名单"}</div>
    </section>;
  }

  const setMode = (kind: Kind, custom: boolean): void => {
    setWhitelist(current => {
      if (!current) return current;
      if (kind === "skills") {
        return {
          ...current,
          enabledSkills: custom ? (current.enabledSkills ?? sortedSkills.map(item => item.id)) : null,
        };
      }
      return {
        ...current,
        enabledMcpProviders: custom ? (current.enabledMcpProviders ?? sortedServers.map(item => item.id)) : null,
      };
    });
    setMessage(null);
  };

  const toggle = (kind: Kind, id: string, checked: boolean): void => {
    setWhitelist(current => {
      if (!current) return current;
      if (kind === "skills") {
        const base = current.enabledSkills ?? [];
        return { ...current, enabledSkills: checked ? [...new Set([...base, id])] : withoutId(base, id) };
      }
      const base = current.enabledMcpProviders ?? [];
      return { ...current, enabledMcpProviders: checked ? [...new Set([...base, id])] : withoutId(base, id) };
    });
    setMessage(null);
  };

  const setAll = (kind: Kind, items: readonly WhitelistItem[]): void => {
    setWhitelist(current => current && (kind === "skills"
      ? { ...current, enabledSkills: items.map(item => item.id) }
      : { ...current, enabledMcpProviders: items.map(item => item.id) }));
    setMessage(null);
  };

  const save = async (): Promise<void> => {
    const api = window.api?.workspace?.capabilityWhitelist;
    if (!api) { setError("能力白名单接口不可用"); return; }
    setSaving(true);
    setError(null);
    try {
      const result = await api.save(workspaceId, whitelist);
      if (!result.ok) throw new Error(result.error ?? "保存失败");
      const next = await api.get(workspaceId) ?? whitelist;
      setWhitelist(next);
      setSavedWhitelist(next);
      setMessage("已保存；本工作区的后续任务按新白名单生效");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };

  const renderGroup = (kind: Kind): React.JSX.Element => {
    const isSkills = kind === "skills";
    const label = isSkills ? "Skill" : "MCP";
    const items = isSkills ? sortedSkills : sortedServers;
    const value = isSkills ? whitelist.enabledSkills : whitelist.enabledMcpProviders;
    const query = isSkills ? skillQuery : mcpQuery;
    const setQuery = isSkills ? setSkillQuery : setMcpQuery;
    const custom = value !== null;
    const normalizedQuery = query.trim().toLowerCase();
    const visible = custom
      ? items.filter(item => !normalizedQuery
        || item.name.toLowerCase().includes(normalizedQuery)
        || item.id.toLowerCase().includes(normalizedQuery)
        || item.detail.toLowerCase().includes(normalizedQuery))
      : [];
    const selectedCount = custom ? items.filter(item => includesCaseInsensitive(value, item.id)).length : items.length;

    return <section className="capability-card" aria-labelledby={`capability-${kind}-title`}>
      <div className="capability-card-head">
        <div>
          <h3 id={`capability-${kind}-title`}>{label}</h3>
          <p>{isSkills
            ? "仅放行选中的 Skill；任务可用的范围仍受全局启用集合限制。"
            : "仅放行选中的 MCP 服务；任务可用的范围仍受全局启用集合限制。"}</p>
        </div>
        <div className="capability-mode" role="group" aria-label={`${label} 白名单模式`}>
          <button type="button" aria-pressed={!custom} onClick={() => setMode(kind, false)}>沿用全局</button>
          <button type="button" aria-pressed={custom} onClick={() => setMode(kind, true)}>自定义白名单</button>
        </div>
      </div>
      {custom ? (
        <div className="capability-card-body">
          <div className="capability-toolbar">
            <label className="capability-search">
              <IconSearch size={14} aria-hidden="true" />
              <input
                aria-label={`搜索 ${label}`}
                placeholder={`搜索 ${label}…`}
                value={query}
                onChange={event => setQuery(event.target.value)}
              />
            </label>
            <span className="capability-count">{selectedCount} / {items.length}</span>
            <button type="button" className="capability-link" disabled={items.length === 0}
              onClick={() => setAll(kind, items)}>全选</button>
            <button type="button" className="capability-link" disabled={selectedCount === 0}
              onClick={() => setAll(kind, [])}>清空</button>
          </div>
          {visible.length > 0 ? (
            <div className="capability-grid">
              {visible.map(item => {
                const checked = includesCaseInsensitive(value, item.id);
                return <label className="capability-item" key={item.id}>
                  <input type="checkbox" checked={checked}
                    onChange={event => toggle(kind, item.id, event.target.checked)} />
                  <span className="capability-item-main">
                    <span className="capability-item-name" title={item.name}>{item.name}</span>
                    <span className="capability-item-detail" title={item.detail}>{item.detail}</span>
                  </span>
                </label>;
              })}
            </div>
          ) : (
            <div className="capability-empty">
              {items.length === 0
                ? `当前没有全局已启用的 ${label}，白名单暂时为空。`
                : `没有匹配“${query.trim()}”的 ${label}。`}
            </div>
          )}
        </div>
      ) : (
        <div className="capability-global-note">
          <span className="capability-status-dot" aria-hidden="true" />
          <span>{items.length > 0
            ? `不限制，沿用全局已启用的 ${items.length} 个 ${label}。`
            : `当前没有全局已启用的 ${label}。`}</span>
        </div>
      )}
    </section>;
  };

  return <section className="workspace-capability-whitelist">
    <header className="capability-whitelist-header">
      <div>
        <h2>能力白名单</h2>
        <p>不限制时沿用全局已启用的 Skill 与 MCP；设置后仅放行白名单与全局启用集合的交集。Dots 不受此设置影响。</p>
      </div>
      <span className="capability-scope-badge">仅本工作区</span>
    </header>
    {error && <div className="capability-alert" role="alert">{error}</div>}
    {message && <div className="capability-notice" role="status">{message}</div>}
    {renderGroup("skills")}
    {renderGroup("mcp")}
    <footer className="capability-savebar">
      <div className="capability-save-meta">
        <span className={`capability-save-dot${dirty ? " is-dirty" : ""}`} aria-hidden="true" />
        <span>{dirty ? "有未保存的更改" : "当前白名单已保存"}</span>
      </div>
      <button type="button" className="btn primary" disabled={saving || !dirty} onClick={() => void save()}>
        {saving ? "保存中…" : "保存白名单"}
      </button>
    </footer>
  </section>;
}
