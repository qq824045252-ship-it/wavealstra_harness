/**
 * Core SQLite guard ratchet.
 *
 * Core 模式下 AppDatabase 不持有本地 SQLite 连接，任何 `db.connection` 直连都会抛
 * 「此操作仍依赖本地 SQLite，Core 数据库要求使用领域 IPC」。本用例把当前仍直连的
 * 位置冻结成基线：新增或扩散的直连会让门禁失败，删除直连后可用 --update 收紧基线。
 *
 * 这是"未迁移面"的棘轮，不是迁移完成的证明：基线里的每一条都仍需按子系统迁到领域 IPC。
 */
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseTs } from "@babel/parser";

const ROOT = existsSync(join(process.cwd(), "src", "main"))
  ? process.cwd()
  : resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SOURCE_ROOT = join(ROOT, "src", "main");
const BASELINE_PATH = join(ROOT, "scripts", "core-sqlite-guard-baseline.json");
const UPDATE = process.argv.includes("--update");

const USAGE = /\bdb\.connection\b/;

/**
 * 同步夹具访问器：这些方法只能读本地 SQLite 夹具，Core 模式下必抛
 * 「仅用于夹具」。业务层调到它们，就等于把「读不到」伪装成「没有数据」——
 * `DotsDelegations.list()` 就是这么让 deliveries / 任务详情在 Core 模式下崩的。
 * 每条都必须有异步替代（`listAsync` 等），并且只允许在自己的实现文件里出现。
 */
const SYNC_FIXTURE_ACCESSORS: Array<{ pattern: RegExp; allow: RegExp; hint: string }> = [
  {
    pattern: /\bdotsDelegations\.list\(/,
    allow: /src\/main\/dots\//,
    hint: "改用 dotsDelegations.listAsync()（走 Core dots_delegation_data 的 list 查询）",
  },
];

/** 只在 main 里扫；`allow` 之外的任何调用都算新增的同步夹具依赖。 */
function findSyncFixtureCalls(): string[] {
  const hits: string[] = [];
  for (const file of walk(SOURCE_ROOT)) {
    const rel = relative(ROOT, file).replaceAll("\\", "/");
    if (SYNC_FIXTURE_ACCESSORS.some(rule => rule.allow.test(rel))) continue;
    const text = readFileSync(file, "utf8");
    text.split("\n").forEach((line, index) => {
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) return;
      for (const rule of SYNC_FIXTURE_ACCESSORS) {
        if (rule.pattern.test(line)) hits.push(`${rel}:${index + 1} → ${rule.hint}`);
      }
    });
  }
  return hits;
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (name.endsWith(".ts") && !name.endsWith(".d.ts")) out.push(path);
  }
  return out;
}

function countDirectConnections(): Map<string, number> {
  const counts = new Map<string, number>();
  for (const file of walk(SOURCE_ROOT)) {
    const text = readFileSync(file, "utf8");
    let count = 0;
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) continue;
      if (USAGE.test(line)) count++;
    }
    if (count > 0) counts.set(relative(ROOT, file).replaceAll("\\", "/"), count);
  }
  return counts;
}

function readBaseline(): Record<string, number> {
  try {
    return JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as Record<string, number>;
  } catch {
    return {};
  }
}

type AstNode = Record<string, any>;

function traverse(node: unknown, visitors: Record<string, (n: AstNode, ancestors: AstNode[]) => void>, ancestors: AstNode[] = []): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) traverse(item, visitors, ancestors);
    return;
  }
  const typed = node as AstNode;
  if (typeof typed.type !== "string") return;
  visitors[typed.type]?.(typed, ancestors);
  ancestors.push(typed);
  for (const key of Object.keys(typed)) {
    if (key === "loc" || key === "start" || key === "end" || key === "tokens" || key === "comments") continue;
    const value = typed[key];
    if (value && typeof value === "object") traverse(value, visitors, ancestors);
  }
  ancestors.pop();
}

/**
 * AST 级双轨守卫：自动发现 src/main 下所有同时定义了 `foo` 与 `fooAsync` 的类方法，
 * 禁止任何 Agent 工具扩展（*-extension.ts / *Extension.ts）误调同步版 `foo`。
 * 只要出现就失败（无基线），防止 Core 模式下再次漏写 `Async`。
 */
function findExtensionDualTrackSyncCalls(): string[] {
  const extractTypeName = (typeAnn: AstNode | null | undefined): string | null => {
    if (!typeAnn) return null;
    let t: AstNode = typeAnn.type === "TSTypeAnnotation" ? typeAnn.typeAnnotation : typeAnn;
    if (t.type === "TSUnionType") {
      const nonNull = (t.types as AstNode[]).filter((x) => x.type !== "TSNullKeyword" && x.type !== "TSUndefinedKeyword");
      if (nonNull.length === 1) t = nonNull[0];
    }
    return t.type === "TSTypeReference" && t.typeName?.type === "Identifier" ? String(t.typeName.name) : null;
  };
  const extractInlineProps = (typeAnn: AstNode | null | undefined): Map<string, string> | null => {
    if (!typeAnn) return null;
    const t: AstNode = typeAnn.type === "TSTypeAnnotation" ? typeAnn.typeAnnotation : typeAnn;
    if (t.type !== "TSTypeLiteral") return null;
    const props = new Map<string, string>();
    for (const member of t.members as AstNode[]) {
      if (member.type === "TSPropertySignature" && member.key?.type === "Identifier") {
        const tn = extractTypeName(member.typeAnnotation);
        if (tn) props.set(String(member.key.name), tn);
      }
    }
    return props;
  };

  const classDualMethods = new Map<string, Set<string>>();
  const classFields = new Map<string, Map<string, string>>();
  const interfaceProps = new Map<string, Map<string, string>>();
  const parsedExtensions: Array<{ rel: string; ast: AstNode }> = [];

  for (const file of walk(SOURCE_ROOT)) {
    const rel = relative(ROOT, file).replaceAll("\\", "/");
    if (rel.includes(".test.") || rel.includes("__tests__")) continue;
    const ast = parseTs(readFileSync(file, "utf8"), {
      sourceType: "module",
      plugins: ["typescript", "decorators-legacy"],
      errorRecovery: true,
    }) as unknown as AstNode;
    if (/(?:-extension|Extension)\.ts$/.test(rel)) parsedExtensions.push({ rel, ast });

    traverse(ast, {
      TSInterfaceDeclaration(node) {
        const name = String(node.id.name);
        const props = interfaceProps.get(name) ?? new Map<string, string>();
        for (const m of node.body.body as AstNode[]) {
          if (m.type === "TSPropertySignature" && m.key?.type === "Identifier") {
            const tn = extractTypeName(m.typeAnnotation);
            if (tn) props.set(String(m.key.name), tn);
          }
        }
        interfaceProps.set(name, props);
      },
      TSTypeAliasDeclaration(node) {
        const props = extractInlineProps(node.typeAnnotation);
        if (props) interfaceProps.set(String(node.id.name), props);
      },
      ClassDeclaration(node) {
        if (!node.id) return;
        const className = String(node.id.name);
        const methods = new Map<string, boolean>();
        const fields = new Map<string, string>();
        for (const item of node.body.body as AstNode[]) {
          if ((item.type === "ClassMethod" || item.type === "ClassProperty") && item.key?.type === "Identifier") {
            const mName = String(item.key.name);
            methods.set(mName, Boolean(item.async));
            if (item.type === "ClassProperty") {
              const tn = extractTypeName(item.typeAnnotation);
              if (tn) fields.set(mName, tn);
              else if (item.value?.type === "NewExpression" && item.value.callee?.type === "Identifier") {
                fields.set(mName, String(item.value.callee.name));
              }
            }
            if (item.type === "ClassMethod" && item.kind === "constructor") {
              for (const p of item.params as AstNode[]) {
                if (p.type === "TSParameterProperty" && p.parameter?.type === "Identifier") {
                  const tn = extractTypeName(p.parameter.typeAnnotation);
                  if (tn) fields.set(String(p.parameter.name), tn);
                }
              }
            }
            if (item.type === "ClassMethod" && item.kind === "get") {
              const tn = extractTypeName(item.returnType);
              if (tn) fields.set(mName, tn);
            }
          }
        }
        const dual = new Set<string>();
        for (const [mName, isAsync] of methods) {
          if (!isAsync && !mName.endsWith("Async") && methods.has(`${mName}Async`)) dual.add(mName);
        }
        if (dual.size) classDualMethods.set(className, dual);
        if (fields.size) classFields.set(className, fields);
      },
    });
  }

  const hits: string[] = [];
  for (const { rel, ast } of parsedExtensions) {
    const varTypes = new Map<string, string>();
    const inlineObjTypes = new Map<string, Map<string, string>>();
    const recordParam = (p: AstNode): void => {
      const id: AstNode = p.type === "TSParameterProperty" ? p.parameter : p.type === "AssignmentPattern" ? p.left : p;
      if (id.type === "Identifier") {
        const tn = extractTypeName(id.typeAnnotation);
        if (tn) varTypes.set(String(id.name), tn);
        const inline = extractInlineProps(id.typeAnnotation);
        if (inline) inlineObjTypes.set(String(id.name), inline);
      } else if (id.type === "ObjectPattern") {
        const tn = extractTypeName(id.typeAnnotation);
        const propMap = extractInlineProps(id.typeAnnotation) ?? (tn ? (interfaceProps.get(tn) ?? classFields.get(tn)) : null);
        if (propMap) {
          for (const prop of id.properties as AstNode[]) {
            if (prop.type === "ObjectProperty" && prop.key?.type === "Identifier") {
              const local = prop.value?.type === "Identifier" ? String(prop.value.name)
                : prop.value?.type === "AssignmentPattern" && prop.value.left?.type === "Identifier" ? String(prop.value.left.name) : null;
              const propType = propMap.get(String(prop.key.name));
              if (local && propType) varTypes.set(local, propType);
            }
          }
        }
      }
    };
    const resolveExprType = (expr: AstNode | null | undefined): string | null => {
      if (!expr) return null;
      if (expr.type === "TSNonNullExpression") return resolveExprType(expr.expression);
      if (expr.type === "TSAsExpression") return extractTypeName(expr.typeAnnotation) ?? resolveExprType(expr.expression);
      if (expr.type === "Identifier") return varTypes.get(String(expr.name)) ?? null;
      if (expr.type === "NewExpression" && expr.callee?.type === "Identifier") return String(expr.callee.name);
      if (expr.type === "MemberExpression" && !expr.computed && expr.property?.type === "Identifier") {
        const prop = String(expr.property.name);
        if (expr.object?.type === "Identifier" && inlineObjTypes.has(String(expr.object.name))) {
          return inlineObjTypes.get(String(expr.object.name))?.get(prop) ?? null;
        }
        const objType = resolveExprType(expr.object);
        if (objType) return classFields.get(objType)?.get(prop) ?? interfaceProps.get(objType)?.get(prop) ?? null;
      }
      return null;
    };

    traverse(ast, {
      FunctionDeclaration(n) { (n.params as AstNode[]).forEach(recordParam); },
      ArrowFunctionExpression(n) { (n.params as AstNode[]).forEach(recordParam); },
      FunctionExpression(n) { (n.params as AstNode[]).forEach(recordParam); },
      ClassMethod(n) { (n.params as AstNode[]).forEach(recordParam); },
      VariableDeclarator(n) {
        if (n.id?.type === "Identifier") {
          const tn = extractTypeName(n.id.typeAnnotation) ?? resolveExprType(n.init);
          if (tn) varTypes.set(String(n.id.name), tn);
        }
      },
    });
    traverse(ast, {
      VariableDeclarator(n) {
        if (n.id?.type === "ObjectPattern" && n.init) {
          const objType = resolveExprType(n.init);
          const propMap = (n.init.type === "Identifier" ? inlineObjTypes.get(String(n.init.name)) : undefined)
            ?? (objType ? (interfaceProps.get(objType) ?? classFields.get(objType)) : undefined);
          if (propMap) {
            for (const prop of n.id.properties as AstNode[]) {
              if (prop.type === "ObjectProperty" && prop.key?.type === "Identifier") {
                const local = prop.value?.type === "Identifier" ? String(prop.value.name)
                  : prop.value?.type === "AssignmentPattern" && prop.value.left?.type === "Identifier" ? String(prop.value.left.name) : null;
                const propType = propMap.get(String(prop.key.name));
                if (local && propType) varTypes.set(local, propType);
              }
            }
          }
        } else if (n.id?.type === "Identifier" && !varTypes.has(String(n.id.name)) && n.init) {
          const tn = resolveExprType(n.init);
          if (tn) varTypes.set(String(n.id.name), tn);
        }
      },
    });
    traverse(ast, {
      CallExpression(node) {
        const callee = node.callee as AstNode;
        if (callee?.type !== "MemberExpression" || callee.computed || callee.property?.type !== "Identifier") return;
        const methodName = String(callee.property.name);
        const recvType = resolveExprType(callee.object);
        if (!recvType || !classDualMethods.get(recvType)?.has(methodName)) return;
        const line = node.loc?.start?.line ?? 0;
        hits.push(`${rel}:${line} → ${recvType}.${methodName}() 有异步版本，请改用 await ${methodName}Async()`);
      },
    });
  }
  return hits;
}

const ZERO_PUBLIC_DUAL_TRACK_SERVICES: ReadonlyArray<{ file: string; className: string }> = [
  { file: "src/main/dots/DotsActions.ts", className: "DotsActions" },
  { file: "src/main/memory/MemoryService.ts", className: "MemoryService" },
  { file: "src/main/agent/AgentService.ts", className: "AgentService" },
  { file: "src/main/project/ProjectService.ts", className: "ProjectService" },
  { file: "src/main/library/LibraryService.ts", className: "LibraryService" },
];

/**
 * 收口后的核心 Service 禁止重新暴露公开同步 + *Async 双轨方法：
 * 任何新加公开同步兄弟方法都会在此门禁失败，确保编译器（tsc）静态兜底所有调用点。
 */
function findPublicDualTrackMethods(): string[] {
  const hits: string[] = [];
  for (const { file, className } of ZERO_PUBLIC_DUAL_TRACK_SERVICES) {
    const abs = join(ROOT, file);
    const ast = parseTs(readFileSync(abs, "utf8"), {
      sourceType: "module",
      plugins: ["typescript", "decorators-legacy"],
    }) as unknown as AstNode;
    traverse(ast, {
      ClassDeclaration(node) {
        if (!node.id || String(node.id.name) !== className) return;
        const methods = new Map<string, { public: boolean; line: number }>();
        for (const item of node.body.body as AstNode[]) {
          if (item.type === "ClassMethod" && item.key?.type === "Identifier") {
            const vis = item.accessibility ? String(item.accessibility) : "public";
            methods.set(String(item.key.name), {
              public: vis === "public",
              line: item.loc?.start?.line ?? 0,
            });
          }
        }
        for (const [mName, info] of methods) {
          if (info.public && !mName.endsWith("Async") && methods.has(`${mName}Async`)) {
            hits.push(`${file}:${info.line} → ${className}.${mName}() 与 ${mName}Async() 同时公开，请保持单轨异步或将夹具同步实现设为 private`);
          }
        }
      },
    });
  }
  return hits;
}

const current = countDirectConnections();
const baseline = readBaseline();
const syncFixtureCalls = findSyncFixtureCalls();
const extensionDualTrackCalls = findExtensionDualTrackSyncCalls();
const publicDualTrackMethods = findPublicDualTrackMethods();

if (UPDATE) {
  const next: Record<string, number> = {};
  for (const key of [...current.keys()].sort()) next[key] = current.get(key)!;
  writeFileSync(BASELINE_PATH, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  console.log(`[core-sqlite-guard] 已更新基线：${Object.keys(next).length} 个文件，${Object.values(next).reduce((a, b) => a + b, 0)} 处直连。`);
  process.exit(0);
}

const added: string[] = [];
for (const [file, count] of current) {
  const allowed = baseline[file] ?? 0;
  if (count > allowed) added.push(`${file}: ${allowed} → ${count}`);
}
const missingBaseline = Object.keys(baseline).filter((file) => !current.has(file));
const decreased = [...current].filter(([file, count]) => (baseline[file] ?? 0) > count);

if (added.length) {
  console.error("[core-sqlite-guard] 新增了本地 SQLite 直连（Core 模式下会抛守卫错误）：");
  for (const entry of added) console.error(`  - ${entry}`);
  console.error("请改用领域 IPC / RuntimeAuditReader；确属既有基线调整才可运行 --update。");
  process.exit(1);
}

// 同步夹具访问器没有基线：只要出现就失败（有异步替代，迁移成本为一条 await）。
if (syncFixtureCalls.length) {
  console.error("[core-sqlite-guard] 业务层调用了同步夹具访问器（Core 模式下必抛「仅用于夹具」）：");
  for (const entry of syncFixtureCalls) console.error(`  - ${entry}`);
  process.exit(1);
}

if (extensionDualTrackCalls.length) {
  console.error("[core-sqlite-guard] Agent 工具扩展调用了存在 *Async 兄弟方法的同步接口（Core 模式下易抛错）：");
  for (const entry of extensionDualTrackCalls) console.error(`  - ${entry}`);
  process.exit(1);
}

if (publicDualTrackMethods.length) {
  console.error("[core-sqlite-guard] 核心 Service 暴露了公开同步 + *Async 双轨方法（违反单轨收敛契约）：");
  for (const entry of publicDualTrackMethods) console.error(`  - ${entry}`);
  process.exit(1);
}

if (missingBaseline.length) {
  console.log(`[core-sqlite-guard] ${missingBaseline.length} 个基线文件已不再直连，可运行 --update 收紧基线。`);
}
if (decreased.length) console.log(`[core-sqlite-guard] 有 ${decreased.length} 个文件直连数量下降，可运行 --update 收紧基线。`);

console.log(`[core-sqlite-guard] OK：${current.size} 个文件仍在基线内，未新增直连。`);
