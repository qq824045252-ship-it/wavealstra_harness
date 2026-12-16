import { resolve } from "node:path";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { OFFICE_USE_TOOLS } from "../../../shared/office-use";
import { CAD_USE_TOOLS } from "../../../shared/cadcraft";
import { DRAWIO_USE_TOOLS } from "../../../shared/drawio-use";
import { fileResourceAddress, resourcePathContains } from "../../platform/resource-identity";

type Access = { mode: "read" | "write"; path: string; entity: string | null };
type Request = { inspect: () => Access[]; accesses: Access[]; grant: (release: () => void) => void;
  reject: (error: unknown) => void; detach: () => void };
const active = new Set<Request>();
const pending: Request[] = [];

function conflicts(left: Access[], right: Access[]): boolean {
  return left.some(a => right.some(b => (a.mode === "write" || b.mode === "write")
    && (a.entity !== null && a.entity === b.entity || resourcePathContains(a.path, b.path) || resourcePathContains(b.path, a.path))));
}

function drain(): void {
  const waiting: Request[] = [];
  for (const request of [...pending]) {
    try { request.accesses = request.inspect(); }
    catch (error) { pending.splice(pending.indexOf(request), 1); request.detach(); request.reject(error); continue; }
    if ([...active, ...waiting].some(other => conflicts(request.accesses, other.accesses))) {
      waiting.push(request);
      continue;
    }
    pending.splice(pending.indexOf(request), 1);
    request.detach(); active.add(request);
    let released = false;
    request.grant(() => { if (released) return; released = true; active.delete(request); drain(); });
  }
}

function acquire(inspect: () => Access[], signal?: AbortSignal): Promise<() => void> {
  signal?.throwIfAborted();
  return new Promise((grant, reject) => {
    const abort = () => {
      const index = pending.indexOf(request);
      if (index < 0) return;
      pending.splice(index, 1); request.detach(); reject(signal?.reason ?? new Error("工具等待已取消")); drain();
    };
    const request: Request = { inspect, accesses: [], grant, reject, detach: () => signal?.removeEventListener("abort", abort) };
    pending.push(request); signal?.addEventListener("abort", abort, { once: true }); drain();
  });
}

export async function withCodeReviewLease<T>(path: string, operation: () => T): Promise<T> {
  const release = await acquire(() => {
    try { const address = fileResourceAddress(path); return [{ mode: "write" as const, path: address.path, entity: address.entity }]; }
    catch { return [{ mode: "write" as const, path, entity: null }]; }
  });
  try { return operation(); } finally { release(); }
}

const writeTools = new Set<string>(["write", "edit", "pstack_decision_append", "pstack_eval_save",
  OFFICE_USE_TOOLS.documentCreate, CAD_USE_TOOLS.create, CAD_USE_TOOLS.edit, CAD_USE_TOOLS.export,
  DRAWIO_USE_TOOLS.create, DRAWIO_USE_TOOLS.edit, DRAWIO_USE_TOOLS.layout, DRAWIO_USE_TOOLS.export]);
const readTools = new Set<string>(["read", "ls", "find", "grep", "glob", OFFICE_USE_TOOLS.documentRead,
  CAD_USE_TOOLS.inspect, DRAWIO_USE_TOOLS.read, DRAWIO_USE_TOOLS.link]);

function inspectAccess(name: string, value: unknown, cwd: string): Access[] {
  if (!writeTools.has(name) && !readTools.has(name)) return [];
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const input = value as { path?: unknown; file_path?: unknown };
  const path = typeof input.path === "string" ? input.path : typeof input.file_path === "string" ? input.file_path : undefined;
  if (!path) return [];
  const resolved = resolve(cwd, path);
  try {
    const address = fileResourceAddress(resolved);
    return [{ mode: writeTools.has(name) ? "write" : "read", path: address.path, entity: address.entity }];
  } catch {
    return [{ mode: writeTools.has(name) ? "write" : "read", path: resolved, entity: null }];
  }
}

/** Serialize only conflicting reads/writes of the same file; unrelated tools stay parallel. */
export function withDurableToolCoordination(tool: ToolRegistration, fallbackCwd: string,
  beforeExecute?: (name: string, args: unknown, cwd: string) => void): ToolRegistration {
  return { ...tool, execute: async (args, api, context) => {
    const cwd = (await api.agent(context)).cwd ?? fallbackCwd;
    const accesses = inspectAccess(tool.name, args, cwd);
    const release = accesses.length ? await acquire(() => inspectAccess(tool.name, args, cwd), context.abortSignal) : undefined;
    try {
      beforeExecute?.(tool.name, args, cwd);
      return await tool.execute(args, api, context);
    } finally { release?.(); }
  } };
}
