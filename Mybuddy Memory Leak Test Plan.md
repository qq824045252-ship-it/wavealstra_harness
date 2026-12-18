# MyBuddy（wavealstra_harness `0977b5a`）内存增长与 OOM 根因定位测试方案

## 1. 测试目标与排查原则

本方案只解决一件事：**先用可复现、可量化的数据把内存账算清楚，再决定改哪几行代码**。针对当前已观测到的现象（重启恢复 2 个任务即达 **~3.5 GB**；此前双任务大量子代理并发峰值 **22.1 GB** 触发 OOM kill；任务推进后内存不回收），需要回答四个关键问题：

1. **谁占了大头**：`uwsm` cgroup 峰值中，MyBuddy 自身进程（Main / Renderer / GPU）占多少，被 `bash` 拉起的外部子进程（`cargo` / `rustc` / `node` / `vitest` / `tsgo` / MCP）占多少？
2. **进程内是谁在涨**：MyBuddy 自身 RSS 中，V8 JS Heap、External/ArrayBuffer（SQLite / IPC）、Native C++ 堆（ONNX Runtime Arena / Chromium）各自占比多少？
3. **为什么不回收**：子代理结束并静置 5 分钟后，内存是否回落？如果不回落，Retainer 是 `DurableSubagents` 的 `result.messages` / `tool.detail` 字符串、`DurableBotService.opened`，还是 ONNX CPU Arena？
4. **单变量复现**：哪一个操作能在 5 分钟内稳定复现内存阶梯式上涨且不回落？

### 排查红线

- **先观测、不改业务代码**：T0–T4 全部使用只读采样、配置开关或受控启动参数完成，避免边改边测污染基线。
- **隔离桌面会话**：复现压测时用 `systemd-run --user --scope -p MemoryHigh=10G -p MemoryMax=12G` 限制测试实例上限，防止再次把 22.1 GB 打满导致桌面 OOM。
- **区分静态与动态**：所有结论必须以本机实测的 cgroup / RSS / Heap Snapshot 数值为准。

---

## 2. 待验证假设矩阵（H1–H5）

| 假设编号 | 疑似根因（源码定位） | 预期症状 | 决定性判据 |
| :--- | :--- | :--- | :--- |
| **H1** | `uwsm` cgroup 下并发子进程树叠加（`src/shared/subagent-execution-policy.ts:7-8` 默认 `MAX_CONCURRENCY=100`，`DurableExecutionEnv.ts` 无全局并发门控） | 峰值在几秒到几十秒内冲高至 10–22 GB，子进程退出后骤降 | cgroup `memory.peak` 远大于 `mybuddy` 进程群 RSS 之和；采样 `Top` 进程出现多个 `rustc`/`cargo`/`node`/`vitest` |
| **H2** | `DurableSubagents.ts` 全量 `result.messages` 的 $O(N^2)$ 滞留与序列化（`DurableSubagents.ts:353-373, 1045-1046`、`DurableRuntimeLifecycle.ts:1341`、`DurableHistoryProjection.ts:245, 273-276`） | 每完成一个子代理，主进程 + 渲染进程 RSS 阶梯式上升，全部结束后静置 5 分钟仍不回落 | 主进程与渲染进程 V8 `heapUsed` 同步上涨；Heap Snapshot 中大量残留 `SingleResult` / `tool.detail` 超大字符串；Durable SQLite 中单条 `toolResult` 的 `details` 达数 MB–数十 MB |
| **H3** | `SemanticRuntime` ONNX Runtime CPU Arena 与未释放 `ort.Tensor`（`src/main/index.ts:2945`、`src/main/retrieval/SemanticRuntime.ts:67, 80, 95-103`） | 启动后 1–2 分钟内主进程 RSS 直接抬升 1.0–1.8 GB，且空闲后永不归还 OS | 主进程 `RSS - V8 heapUsed` 差值 > 1 GB；跳过语义索引启动后基线骤降 1 GB 以上 |
| **H4** | `DurableBotService.opened` 永不淘汰 + `AppDatabase.statementCache` 无 LRU（`DurableBotService.ts:192`、`AppDatabase.ts:370, 405-413`） | 依次打开多个历史任务后，切回空白页内存仍持续累积 | 每打开一个大任务主进程 RSS 增加几十到数百 MB，切走静置后不下降 |
| **H5** | 平台层慢性漂移（`ClipboardHistory.ts:74` 1s 轮询、`preload/index.ts:286-288` `onThemeRequest` 缺清理） | 纯空载静置时内存缓慢线性上涨 | T1 纯空载 15 分钟内斜率持续 > 2 MB/min |

---

## 3. 零侵入采样与诊断工具准备

### 3.1 cgroup + 进程树实时采样脚本（只读）

将下面脚本保存为 `/tmp/mybuddy_mem_probe.sh`，可随时对正在运行的 MyBuddy 主进程（例如当前 PID `367208`）按 5 秒周期连续打点，输出 CSV 到 `/tmp/mybuddy_mem_<ts>.csv`：

```bash
#!/usr/bin/env bash
set -euo pipefail

PID="${1:?用法: $0 <mybuddy_main_pid> [interval_sec]}"
INTERVAL="${2:-5}"
OUT="/tmp/mybuddy_mem_$(date +%Y%m%d_%H%M%S).csv"

CG="$(awk -F: '$1=="0"{print $3}' "/proc/${PID}/cgroup")"
CG_DIR="/sys/fs/cgroup${CG}"
if [[ ! -d "$CG_DIR" ]]; then
  echo "找不到 cgroup 目录: $CG_DIR" >&2
  exit 1
fi

echo "ts,cg_current_mb,cg_peak_mb,mybuddy_rss_mb,children_rss_mb,proc_count,top_procs" > "$OUT"
echo "采样已启动: PID=$PID  cgroup=$CG  输出=$OUT (Ctrl+C 停止)"

while kill -0 "$PID" 2>/dev/null; do
  TS="$(date +%H:%M:%S)"
  CUR="$(awk '{printf "%.1f", $1/1048576}' "${CG_DIR}/memory.current")"
  PEAK="$(awk '{printf "%.1f", $1/1048576}' "${CG_DIR}/memory.peak")"
  PROCS="$(tr '\n' ',' < "${CG_DIR}/cgroup.procs" | sed 's/,$//')"

  STATS="$(ps -o pid=,rss=,comm= -p "$PROCS" 2>/dev/null | awk '
    {
      cnt++
      rss_mb = $2 / 1024.0
      if ($3 ~ /mybuddy|electron|chrome/) mb += rss_mb
      else ch += rss_mb
    }
    END { printf "%.1f,%.1f,%d", mb, ch, cnt }
  ')"

  TOP="$(ps -o pid=,rss=,comm= --sort=-rss -p "$PROCS" 2>/dev/null | head -n 5 | awk '{printf "%s(%s:%.0fM);", $3, $1, $2/1024}')"
  echo "${TS},${CUR},${PEAK},${STATS},\"${TOP}\"" | tee -a "$OUT"
  sleep "$INTERVAL"
done
```

赋予执行权限并运行：

```bash
chmod +x /tmp/mybuddy_mem_probe.sh
/tmp/mybuddy_mem_probe.sh 367208 5
```

### 3.2 Durable SQLite 体积与超大 `details` 体检脚本（只读）

直接检查 `~/.mybuddy/` 下各任务持久化数据库的文件体积、WAL 体积，以及单条最大 entry 的字节数（用于快速验证 **H2** 是否已经把巨型 `subagent` `details` 写进库里）：

```bash
python3 - << 'EOF'
import os, glob, sqlite3

root = os.path.expanduser("~/.mybuddy")
dbs = []
for dirpath, _, filenames in os.walk(root):
    for f in filenames:
        if f.endswith(".db") or f.endswith(".sqlite") or f.endswith(".sqlite3"):
            p = os.path.join(dirpath, f)
            wal = p + "-wal"
            sz = os.path.getsize(p)
            wsz = os.path.getsize(wal) if os.path.exists(wal) else 0
            dbs.append((sz + wsz, sz, wsz, p))

dbs.sort(reverse=True)
print("=== Top 15 SQLite DBs (by DB + WAL size) ===")
for total, sz, wsz, p in dbs[:15]:
    print(f"{total/1048576:8.2f} MB (db={sz/1048576:.2f}M, wal={wsz/1048576:.2f}M)  {p}")

print("\n=== 检查大库中最大单行 BLOB/TEXT（只读） ===")
for total, _, _, p in dbs[:5]:
    if total < 5 * 1048576:
        continue
    try:
        con = sqlite3.connect(f"file:{p}?mode=ro", uri=True)
        cur = con.cursor()
        tables = [r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table'")]
        print(f"\nDB: {p}")
        for t in tables:
            cols = [r[1] for r in cur.execute(f"PRAGMA table_info('{t}')")]
            for c in cols:
                if any(k in c.lower() for k in ("data", "payload", "model", "value", "json", "content", "body")):
                    row = cur.execute(f"SELECT COUNT(*), MAX(LENGTH({c})), SUM(LENGTH({c})) FROM '{t}'").fetchone()
                    if row and row[1] and row[1] > 100_000:
                        print(f"  {t}.{c}: rows={row[0]}, max={row[1]/1048576:.2f}MB, sum={(row[2] or 0)/1048576:.2f}MB")
        con.close()
    except Exception as e:
        print(f"  skip {p}: {e}")
EOF
```

### 3.3 拆分主进程 V8 堆 vs Native 堆（仅在需要深入定位进程内不回收时启用）

启动测试实例时附带 `--inspect=127.0.0.1:9229`，即可用 Chromium/Edge 打开 `chrome://inspect` 连上主进程：

- **Console 执行一次即可区分 V8 与 Native**：
  ```js
  const m = process.memoryUsage();
  Object.fromEntries(Object.entries(m).map(([k, v]) => [k, (v / 1048576).toFixed(1) + " MB"]));
  ```
  - 若 `rss` 很大（如 2500 MB）但 `heapUsed` 很小（如 200 MB）→ **Native C++ 堆**（优先怀疑 ONNX Arena / SQLite mmap / Chromium）。
  - 若 `heapUsed` 随子代理数量阶梯上涨且手动触发 GC 后不下降 → **V8 JS 堆强引用滞留**（拍摄 Before/After 两份 Heap Snapshot，按 `Comparison` 视图排序 `Size Delta`，直接定位 Retainer）。

---

## 4. 分阶段隔离实验步骤（T0–T5）

建议严格按 **T0 → T3a → T1/T2 → T3b → T4 → T5** 的顺序执行，前两步就能把 80% 的嫌疑收口。

### T0：现网运行态基线抓取（零改动、5 分钟）

- **前提**：不重启当前正在运行的 MyBuddy（PID `367208`）。
- **步骤**：
  1. 运行 `/tmp/mybuddy_mem_probe.sh 367208 5`，持续采样 3–5 分钟（覆盖至少一轮工具/子代理活动）。
  2. 运行第 3.2 节的 SQLite 只读体检脚本，记录 `wavealstra_harness` 与 `myplot` 对应 Durable DB 的体积、WAL 体积及最大单行字节数。
  3. 记录当前 `~/.mybuddy/subagent.json` 中是否配置了 `maxConcurrency`（未配置即默认 100）。
- **判据**：
  - 看 `cg_current_mb` 里 `mybuddy_rss_mb` 与 `children_rss_mb` 的比例，直接确定 3.5 GB 基线中「自身 vs 子进程」的初始分账。
  - 若 Durable DB 里单条 entry 达到数 MB 以上，优先锁定 **H2**。

### T1：纯空载静置测试（测基线与 H3 / H5）

- **前提**：关闭现有实例后，用受限 cgroup 启动一个干净观察实例（不恢复活跃任务，停留在空白/列表页）：
  ```bash
  systemd-run --user --scope -p MemoryHigh=10G -p MemoryMax=12G \
    /home/krafemo/Projects/github/wavealstra_harness/release/linux-unpacked/mybuddy \
    --inspect=127.0.0.1:9229
  ```
- **步骤**：
  1. 启动采样脚本，不点击任何任务，静置 **15 分钟**。
  2. 分别记录 `t=1m / 3m / 5m / 10m / 15m` 的 `mybuddy_rss_mb` 和主进程 `process.memoryUsage()`。
- **判据**：
  - `t=1m → 3m` 内若主进程 `rss - heapUsed` 突然抬升 1 GB+ 且 15 分钟不回落 → **实锤 H3（ONNX Arena 常驻）**。
  - `t=5m → 15m` 若斜率仍持续 > 2 MB/min → **实锤 H5（空载轮询/平台层慢性泄漏）**；否则排除 H5 为主因。

### T2：ONNX 语义索引隔离对照（精确量化 H3）

- **步骤**：
  1. 确认 T1 中 `SemanticRuntime` 是否在启动后加载了模型（可用 `lsof -p <main_pid> | grep -iE 'onnx|bge|model'` 确认进程是否映射了 `.onnx` 模型文件）。
  2. 对比测试：临时移开或重命名本地模型缓存目录（或在测试副本中不触发索引）重启一次，同样静置 5 分钟记录 `mybuddy_rss_mb`。
- **判据**：两次重启的稳定态 `mybuddy_rss_mb` 差值，即为 **H3（ONNX Runtime）的精确静态内存账单**。

### T3a：受控纯只读子代理压测（精确量化 H2，排除外部编译进程干扰）

- **目的**：把 **H2（`DurableSubagents` 内存滞留）** 和 **H1（`cargo`/`node` 子进程）** 彻底解耦。
- **步骤**：
  1. 在单一测试任务中派发 **12 个并行只读子代理**（仅使用 `read` / `grep` / `ls`，明确禁止调用 `bash` 执行编译/测试，每个子代理读取 10–15 个源码文件并输出一份总结）。
  2. 采样脚本全程 2 秒打点；记录 4 个节点：
     - **A 点**：派发前；
     - **B 点**：进行到一半（6 个完成、6 个运行中）；
     - **C 点**：12 个全部完成瞬间；
     - **D 点**：全部完成后不切任务、静置 **5 分钟**，并在 DevTools 手动点一次 GC。
  3. 重复第二波同样的 12 个只读子代理，记录第二波结束后静置 5 分钟的 **E 点**。
- **判据**：
  - 若 `A → B → C` 主进程与渲染进程 RSS 呈明显阶梯上涨，且 `C → D`（静置 + GC 后）回收不足 30%、`D → E` 继续叠加 → **实锤 H2 为进程内不回收主因**。
  - 同时观察渲染进程 RSS 是否与主进程同步大涨，以确认 `tool.detail` 跨 IPC 广播的二次放大效应。

### T3b：双任务并发重编译压测（精确量化 H1）

- **前提**：在 `systemd-run --user --scope -p MemoryHigh=10G -p MemoryMax=12G` 保护下执行，防止误伤桌面。
- **步骤**：
  1. **第一轮（默认配置）**：不限制 `maxConcurrency`，模拟真实场景——在 `myplot`（`cargo check` / `cargo test`）和 `wavealstra_harness`（`pnpm test` / `tsgo`）两个任务同时派发 8 个带 `bash` 的子代理。观察 `cg_current_mb`、`cg_peak_mb`、`children_rss_mb` 和 `top_procs`。
  2. **第二轮（限流对照）**：在 `~/.mybuddy/subagent.json` 中临时把 `maxConcurrency` 设为 `3`，重启后执行完全相同的双任务派发。
- **判据**：
  - 对比两轮的 `cg_peak_mb` 与 `children_rss_mb` 峰值。若默认配置轻松冲破 10–12 GB 而限流后稳在 4–6 GB → **实锤 H1 是把总峰值顶到 22.1 GB 的决定性放大器**。

### T4：多任务切换滞留测试（验证 H4）

- **步骤**：
  1. 在同一实例中，依次点开 6–8 个包含长历史对话的旧任务（等待界面渲染完成），再切回一个空白新任务。
  2. 静置 5 分钟并手动触发一次 GC，观察 `mybuddy_rss_mb` 与主进程 `heapUsed` 是否回落到打开第一个任务时的水平。
- **判据**：每打开一个历史任务都会留下不可回收的净增量且切走后不下降 → **实锤 H4（`DurableBotService.opened` 无空闲淘汰）**。

### T5：Heap Snapshot 对象级定责（锁定具体 Retainer）

- **触发条件**：仅当 T3a 或 T4 显示主进程或渲染进程 `heapUsed` 出现不可回收增长时执行。
- **步骤**：
  1. 在 T3a 的 **A 点**（派发前）通过 `chrome://inspect` 拍下主进程 Snapshot 1（以及渲染进程 DevTools Snapshot 1）。
  2. 在 **D 点**（子代理全部结束、静置 5 分钟并手动 GC 后）拍下 Snapshot 2。
  3. 切换到 `Comparison` 视图，按 `Size Delta` 降序截前 10 项，点开 Top 3 的 `Retainers` 树。
- **判据**：直接记录 Top 3 滞留对象的构造函数、总增量 MB、以及挂在哪个字段下（例如 `DurableHistoryProjection.rows` / `entries` / `results`、`DurableBotService.opened`、`latestPredictionFork`、`evidenceTurns` 或 `statementCache`）。

---

## 5. 测试记录表（执行后填写）

| 实验项 | 时间点 / 条件 | `cg_current` (MB) | `cg_peak` (MB) | `mybuddy_rss` (MB) | `children_rss` (MB) | 主进程 `heapUsed` (MB) | 渲染进程 RSS (MB) | Top 进程 / 备注 |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| **T0** | 现网 PID `367208` 基线 | | | | | | | |
| **T1** | 空载 t=1m | | | | | | | |
| **T1** | 空载 t=15m | | | | | | | |
| **T2** | 禁用 ONNX 对比 t=5m | | | | | | | |
| **T3a** | 派发前 (A) | | | | | | | |
| **T3a** | 12 路只读完成 (C) | | | | | | | |
| **T3a** | 静置 5m + GC (D) | | | | | | | |
| **T3a** | 第二波静置 5m (E) | | | | | | | |
| **T3b** | 默认并发峰值 | | | | | | | |
| **T3b** | `maxConcurrency=3` 峰值 | | | | | | | |
| **T4** | 打开 8 个历史任务后切走静置 | | | | | | | |

---

## 6. 归因决策规则（跑完直接定 P0）

| 实测特征 | 确诊根因 | 对应下一步修复方向 |
| :--- | :--- | :--- |
| `children_rss` 峰值 > `cg_peak` 的 50%，且限流 `maxConcurrency=3` 后峰值腰斩 | **H1（主因：cgroup 并发子进程树爆炸）** | 下调默认 `maxConcurrency`，并增加跨任务全局子代理/重型命令并发门控 |
| T3a 无编译子进程下，`D` 点相比 `A` 点净增 > 300 MB 且 `E` 点继续叠加；SQLite 单条 `details` > 1 MB | **H2（主因：`DurableSubagents` 全量 `result.messages` 滞留与序列化）** | `SingleResult` 移出全量 `messages[]`，仅存摘要与 `nativeConversationId`，面板按需读库 |
| T1 空载即达 1.5–2.5 GB，且 T2 禁用 ONNX 后直降 > 1 GB | **H3（主因：ONNX CPU Arena 常驻不归还）** | 关闭/限制 `enableCpuMemArena` 与线程数、释放 `ort.Tensor`，空闲后卸载或迁入可退出 `utilityProcess` |
| T4 切任务后净增持续累积且不回落 | **H4（次因：`DurableBotService.opened` 与 `statementCache` 无淘汰）** | 为非活跃任务增加空闲 `close()` 淘汰，为 `AppDatabase.statementCache` 增加 256 条 LRU |
| T1 空载 15 分钟斜率 > 2 MB/min | **H5（次因：平台轮询/监听泄漏）** | 修复 `onThemeRequest` 取消订阅，评估 Wayland 下 `ClipboardHistory` 轮询改为事件触发或降频 |
