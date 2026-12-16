import { useEffect, useMemo, useState } from "react";
import type { McpServerDto, SkillDto } from "@shared/agent-ipc";
import type { CapabilityWhitelistDto } from "@shared/workspace-capability-whitelist";

const UNRESTRICTED: CapabilityWhitelistDto = { enabledSkills: null, enabledMcpProviders: null };

function includesCaseInsensitive(list: readonly string[] | null, id: string): boolean {
  return Boolean(list?.some(item => item.toLowerCase() === id.toLowerCase()));
}

function withoutId(list: readonly string[], id: string): string[] {
  return list.filter(item => item.toLowerCase() !== id.toLowerCase());
}

/**
 * Workspace-level Skill / MCP allowlists. null keeps the global enabled set;
 * an explicit array intersects with it for tasks in this workspace.
 */
export default function WorkspaceCapabilityWhitelistSection({ workspaceId }: { workspaceId: string }): React.JSX.Element {
  const [whitelist, setWhitelist] = useState<CapabilityWhitelistDto | null>(null);
  const [skills, setSkills] = useState<SkillDto[]>([]);
  const [servers, setServers] = useState<McpServerDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setMessage(null);
    Promise.all([
      window.api?.workspace?.capabilityWhitelist?.get(workspaceId) ?? Promise.resolve(UNRESTRICTED),
      window.api?.agent?.listSkills?.() ?? Promise.resolve([] as SkillDto[]),
      window.api?.mcp?.listServers?.() ?? Promise.resolve([] as McpServerDto[]),
    ]).then(([loaded, skillList, serverList]) => {
      if (cancelled) return;
      setWhitelist(loaded ?? UNRESTRICTED);
      setSkills(skillList.filter(skill => skill.installed && skill.enabled));
      setServers(serverList.filter(server => server.installed && !server.disabled));
    }).catch((cause: unknown) => {
      if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
    }).finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [workspaceId]);

  const sortedSkills = useMemo(() => [...skills].sort((a, b) => a.name.localeCompare(b.name)), [skills]);
  const sortedServers = useMemo(() => [...servers].sort((a, b) => a.name.localeCompare(b.name)), [servers]);

  if (loading) return <div className="workspace-capability-whitelist">正在读取能力白名单…</div>;
  if (!whitelist) return <div className="workspace-capability-whitelist">{error ?? "无法读取能力白名单"}</div>;

  const setWhitelistMode = (kind: "skills" | "mcp", unrestricted: boolean): void => {
    setWhitelist(current => {
      if (!current) return current;
      if (kind === "skills") {
        return { ...current, enabledSkills: unrestricted ? null : (current.enabledSkills ?? sortedSkills.map(skill => skill.id)) };
      }
      return { ...current, enabledMcpProviders: unrestricted ? null : (current.enabledMcpProviders ?? sortedServers.map(server => server.name)) };
    });
    setMessage(null);
  };

  const toggle = (kind: "skills" | "mcp", id: string, checked: boolean): void => {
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

  const save = async (): Promise<void> => {
    const api = window.api?.workspace?.capabilityWhitelist;
    if (!api) { setError("能力白名单接口不可用"); return; }
    setSaving(true);
    setError(null);
    try {
      const result = await api.save(workspaceId, whitelist);
      if (!result.ok) throw new Error(result.error ?? "保存失败");
      setWhitelist(await api.get(workspaceId) ?? whitelist);
      setMessage("已保存；本工作区的后续任务按新白名单生效");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };

  return <section className="workspace-capability-whitelist" style={{ display: "flex", flexDirection: "column", gap: 16 }}>
    <header>
      <h3 style={{ margin: 0 }}>能力白名单</h3>
      <p style={{ margin: "6px 0 0", color: "var(--fg-secondary)" }}>
        不限制时沿用全局已启用的 Skill 与 MCP；设置后仅放行白名单与全局启用集合的交集。Dots 不受此设置影响。
      </p>
    </header>
    {error && <div role="alert" style={{ color: "var(--danger)" }}>{error}</div>}
    {message && <div role="status" style={{ color: "var(--success)" }}>{message}</div>}

    <div>
      <label style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 600 }}>
        <input type="checkbox" checked={whitelist.enabledSkills === null}
          onChange={event => setWhitelistMode("skills", event.target.checked)} />
        不限制 Skill（沿用全局已启用集合）
      </label>
      <div style={{ display: "grid", gap: 6, marginTop: 10 }}>
        {sortedSkills.length === 0 && <span style={{ color: "var(--fg-secondary)" }}>当前没有全局已启用的 Skill</span>}
        {sortedSkills.map(skill => {
          const checked = whitelist.enabledSkills === null || includesCaseInsensitive(whitelist.enabledSkills, skill.id);
          return <label key={skill.id} style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <input type="checkbox" checked={checked} disabled={whitelist.enabledSkills === null}
              onChange={event => toggle("skills", skill.id, event.target.checked)} />
            <span>{skill.name}</span>
            <small style={{ color: "var(--fg-secondary)" }}>{skill.id}</small>
          </label>;
        })}
      </div>
    </div>

    <div>
      <label style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 600 }}>
        <input type="checkbox" checked={whitelist.enabledMcpProviders === null}
          onChange={event => setWhitelistMode("mcp", event.target.checked)} />
        不限制 MCP（沿用全局已启用集合）
      </label>
      <div style={{ display: "grid", gap: 6, marginTop: 10 }}>
        {sortedServers.length === 0 && <span style={{ color: "var(--fg-secondary)" }}>当前没有全局已启用的 MCP</span>}
        {sortedServers.map(server => {
          const checked = whitelist.enabledMcpProviders === null || includesCaseInsensitive(whitelist.enabledMcpProviders, server.name);
          return <label key={server.name} style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <input type="checkbox" checked={checked} disabled={whitelist.enabledMcpProviders === null}
              onChange={event => toggle("mcp", server.name, event.target.checked)} />
            <span>{server.name}</span>
            <small style={{ color: "var(--fg-secondary)" }}>{server.endpoint}</small>
          </label>;
        })}
      </div>
    </div>

    <div>
      <button type="button" className="btn" disabled={saving} onClick={() => void save()}>
        {saving ? "保存中…" : "保存白名单"}
      </button>
    </div>
  </section>;
}
