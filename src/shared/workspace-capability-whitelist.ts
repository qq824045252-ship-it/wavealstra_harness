/** Per-workspace / per-project Skill and MCP allowlists. null = no extra restriction. */
export interface CapabilityWhitelistDto {
  enabledSkills: string[] | null;
  enabledMcpProviders: string[] | null;
}

export const WorkspaceCapabilityIpc = {
  get: "workspace:capability-whitelist:get",
  save: "workspace:capability-whitelist:save",
} as const;

export interface WorkspaceCapabilityApi {
  get(workspaceId: string): Promise<CapabilityWhitelistDto>;
  save(workspaceId: string, request: CapabilityWhitelistDto): Promise<{ ok: boolean; error?: string }>;
}

const EMPTY_WHITELIST: CapabilityWhitelistDto = { enabledSkills: null, enabledMcpProviders: null };

/** Old DB values and malformed JSON are read quietly as "no extra restriction". */
export function normalizeCapabilityWhitelist(value: unknown): CapabilityWhitelistDto {
  if (!value || typeof value !== "object") return { ...EMPTY_WHITELIST };
  const raw = value as Record<string, unknown>;
  return {
    enabledSkills: normalizeWhitelistList(raw.enabledSkills),
    enabledMcpProviders: normalizeWhitelistList(raw.enabledMcpProviders),
  };
}

function normalizeWhitelistList(value: unknown): string[] | null {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") continue;
    const id = item.trim();
    if (!id) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(id);
  }
  return out;
}

/** Case-insensitive allowlist check; null/undefined allows everything globally enabled. */
export function capabilityWhitelistAllows(id: string, whitelist: readonly string[] | null | undefined): boolean {
  if (whitelist == null) return true;
  const key = id.trim().toLowerCase();
  return Boolean(key) && whitelist.some(item => item.trim().toLowerCase() === key);
}

/** Combine project and workspace lists: null is neutral, arrays intersect strictly. */
export function intersectCapabilityWhitelists(
  first: readonly string[] | null | undefined,
  second: readonly string[] | null | undefined,
): string[] | null {
  if (first == null && second == null) return null;
  if (first == null) return [...(second ?? [])];
  if (second == null) return [...first];
  return first.filter(id => capabilityWhitelistAllows(id, second));
}

export function parseWhitelistJson(raw: string | null | undefined): string[] | null {
  if (raw == null) return null;
  try {
    return normalizeWhitelistList(JSON.parse(raw));
  } catch {
    return null;
  }
}
