# MyBuddy 内存增长 / OOM 根因定位报告

- 依据：[Mybuddy Memory Leak Test Plan.md](./Mybuddy%20Memory%20Leak%20Test%20Plan.md)
- 执行时间：2026-12-18 19:39–19:45 CST
- 观测对象：`app-wavealstra\x2dharness-367208.scope`（主进程 PID 367208，渲染进程 367320，由 `uwsm app` 启动）
- 说明：本次以只读采样 + 事后日志为主，另做了一次 `memory.reclaim` 验证（不改业务代码、不重启应用）。

## 1. 结论

**不是 MyBuddy 进程内的 JS/原生堆泄漏；也不是 ONNX Runtime、bot 会话或语句缓存。**

17:47 的 OOM 是 **systemd-oomd** 在系统 RAM+swap 真正耗尽时杀掉了 MyBuddy 作用域（先杀了一个 foot 终端作用域，2 秒后杀 MyBuddy）。直接原因符合 H1 的上游：**MyBuddy 的 agent 子进程（cargo / rustc / linker / node 测试等）与 Electron 同处一个 systemd 作用域/cgroup**，重型构建的匿名内存峰值与大量构建产物页缓存全部记在 MyBuddy 账上，系统内存和 swap 被顶满，oomd 按策略终止了最大作用域（MyBuddy），应用退出，两个任务因此停在 `in_progress`。

测试计划里的 H1 方向正确，但更准确的说法不是「100 路并发子代理」，而是「**agent 在 MyBuddy cgroup 内启动的重型构建/测试子进程**」——17:47 当时只有 2 个任务 + 2 个子代理在跑。

另一个容易误判的点：当前静置状态下 cgroup 里 15–16 GB 的占用 **95% 是可回收的 file page cache**（cargo 构建产物），不是泄漏。应用进程自己的匿名内存只有约 0.6–0.7 GB。

## 2. 实测数据

### 2.1 静置时 cgroup 构成（19:39–19:40）

`/sys/fs/cgroup/.../app-wavealstra\x2dharness-367208.scope`：

| 项目 | 数值 |
| --- | ---: |
| `memory.current` | 15.7 GB（19:39 抽样区间 15.68–15.71 GiB） |
| `memory.peak` | 19.06 GiB（本实例启动以来） |
| `anon` | 604.5 MiB |
| `file` | 14,927 MiB |
| `kernel` | 176 MiB |
| `shmem` | 9.9 MiB |

进程侧（`smaps_rollup`）：

| 进程 | RSS | Pss_Anon |
| --- | ---: | ---: |
| 主进程 367208 | 883 MB | 625 MB |
| 渲染进程 367320 | 263 MB | 114 MB |

结论：mybuddy 进程群合计 RSS ≈ 1.1 GB，而 cgroup current ≈ 15.7 GB；差额几乎全部是 `file`。

### 2.2 大文件和 mincore 驻留（证明 page cache 来源）

`/home/krafemo/Projects/github/myplot/target` 是 `myplot` 任务的 Rust 构建目录，总大小 **42 GiB**。

| 文件 | 大小 | mincore 驻留 |
| --- | ---: | ---: |
| `target/debug/myplot` | 2483.5 MiB | 100%（2483.5 MiB） |
| `target/debug/myplot-cli` | 1692.6 MiB | 62%（1057.0 MiB） |
| `target/debug/build/myplot-desktop/3052.../out/myplot` | 2483.5 MiB | 100%（2483.5 MiB） |
| `target/debug/build/myplot-desktop/8055.../out/myplot-8055...` | 2233.4 MiB | 100%（2233.4 MiB） |
| `target/debug/build/myplot-cli/7887.../out/myplot_cli` | 1692.6 MiB | 62%（1057.0 MiB） |

仅这 5 个文件就驻留约 **9.1 GiB** page cache，与 cgroup `file` 14.9 GiB 基本吻合（加上其余 target 文件）。

构建时间线与任务日志对得上：

- 18:50–19:15：target 下 322 个文件被改写，合计 **10.5 GiB**（是 19:00–19:15 恢复后 myplot 任务跑 `cargo build/test/check` 产生的）；
- 16:00–17:47（OOM 前）：target 下 3552 个文件被改写，合计 **9.70 GiB**；
- myplot 任务的 durable 记录里可见命令：`cargo test --workspace`、`cargo check --workspace --all-targets`、`cargo check --workspace --release`、`cargo build --bin myplot --bin myplot-cli`，以及 `project_verify: cargo-test`。

### 2.3 Page cache 可回收验证

对 cgroup 写 `memory.reclaim`（这是内核回收，不是业务代码行为）：

| 操作 | current | anon | file |
| --- | ---: | ---: | ---: |
| 前 | 15,756 MiB | 598 MiB | 14,980 MiB |
| `echo 4G > memory.reclaim` 后 | 11,608 MiB | **598 MiB（不变）** | 10,884 MiB |
| 再 `echo 9G` 后 | 2,328 MiB | 580 → 7 MiB（转入 swap） | 2,246 MiB |

4 GB 回收全部来自 `file`，匿名内存不动；再回收 9 GB 后 current 掉到约 2.3 GB 且应用仍存活（当前作用域 swap_current ≈ 538 MiB）。这证明约 15 GB 是可回收 page cache，而非泄漏；静置后不回落是因为内核按需保留缓存，直到有内存压力才回收。

### 2.4 17:47 OOM 的 systemd-oomd 日志

`journalctl -u systemd-oomd`（系统日志，未丢失）：

```
17:47:24  Marked ...app-graphical.slice/app-Hyprland-foot-aaf0bf37.scope for killing
          due to memory used (32,762,716,160) / total (33,034,641,408)
          and swap used (7,787,438,080) / total (8,589,930,496) being more than 90.00%
17:47:26  Marked ...app.slice/app-wavealstra\x2dharness-3860140.scope for killing
          due to memory used (33,015,885,824) / total (33,034,641,408)
          and swap used (7,769,534,464) / total (8,589,930,496) being more than 90.00%
```

`systemctl --user show app-wavealstra...-3860140.scope`：

- `Result=oom-kill`
- `MemoryPeak=23,783,804,928`（22.15 GiB）

说明：
- 当时系统 RAM 已用到 33.0/33.0 GB，swap 用到 7.77/8.59 GB（>90%）；swap 里是匿名页，说明是真实的匿名内存压力，而不是只有可回收的页缓存。
- 触发杀进程的是 **systemd-oomd**（不是内核 OOM killer）；systemd-oomd 处于 active，`ManagedOOMMemoryPressure=auto`、`ManagedOOMSwap=auto`，默认 `SwapUsedLimit=90%`。被观察到的那一刻正好先杀了 foot 作用域，2 秒后杀了 MyBuddy 作用域。
- 事后无法还原那一刻失败作用域内部 anon/file 的精确比例（旧 cgroup 目录已不存在），但上面的构建时间线、target 产物量与 oomd 的 swap 指标一起指向：**重型构建/测试子进程的匿名内存 + 构建产物页缓存共同把系统顶满**。

### 2.5 排除项的数据依据

- **H2（DurableSubagents 全量 messages 滞留）**：机制存在——`DurableSubagents.ts` 的 `detailsOf()` 把 `results` 全量塞进 tool details（约 353–373 行），每次刷新（`publish()`）都会带上增长中的结果；`DurableSubagents.ts:1046` 把落盘的完整 `messages` 重新赋给 `result.messages`。但实测量级不对：
  - `~/.mybuddy/durable` 全部合计约 **183 MB**；
  - 最大 durable DB 21.3 MB；所有 durable `entries` 里最大单行 **4.24 MB**；
  - 当前 wavealstra DB 7.66 MB，最大单行 1.05 MB；
  - 主/渲染进程匿名 PSS 合计约 0.74 GB。
  - 结论：H2 会贡献 MB–百 MB 级常驻，但解释不了 15–22 GB；属于「后续可优化，不是本次 OOM 主因」。
- **H3（ONNX Arena）**：`lsof -p 367208` 未发现任何 `.onnx` 映射；主进程匿名 PSS 625 MB；无 1.0–1.8 GB 的静态常驻。H3 排除。
- **H5（空载慢性上涨）**：19:42–19:44 空载采样 current 稳定、进程 RSS 稳定（约 1.09 GB），斜率 ≈ 0；未见 >2 MB/min 的漂移。
- **H4（opened/statementCache 无淘汰）**：未做完整 T4（打开 6–8 个历史任务再切走）实验；当前观测中没有看到主进程匿名内存随任务完成持续累积。
- **子代理默认并发**：`src/shared/subagent-execution-policy.ts:8` `MAX_CONCURRENCY = 100`；`src/main/capabilities/subagent/shared.ts:222` 在未配置时默认取 100；`~/.mybuddy/subagent.json` 里**没有** `maxConcurrency`，所以确实按 100 上限运行。但 17:47 事故时只有 2 个任务 + 2 个子代理。

## 3. 根因表述

1. **账目归属**：MyBuddy 用 `uwsm app` 启动在一个 systemd 作用域内。agent 的 `bash` 工具启动的 `cargo`/`rustc`/`linker`/`node` 等子进程会继承这个 cgroup；它们申请的匿名内存以及读写构建产物产生的 page cache 全部记入 MyBuddy 作用域。
2. **放大器**：`myplot` 的 debug 构建会产出 2.3–2.6 GB 的单体二进制（`target/debug/myplot`、`myplot-cli` 及 `build.rs` 复制出的副本），链接与测试过程会申请大量匿名内存；构建/测试命令由 agent 直接以不限内存、不限并发的方式拉起（默认子代理并发上限 100，无全局重型命令门控）。
3. **OOM 触发**：2026-12-18 17:47 系统 RAM 用到 33.0/33.0 GB、swap 用到 7.77/8.59 GB（>90%），systemd-oomd 先杀 foot 作用域，再杀 MyBuddy 作用域（22.15 GiB 峰值），应用退出，两个 `in_progress` 任务被中断。
4. **当前 15–16 GB 读数的性质**：不是泄漏，是 9–15 GB（最多时约 15 GB）可回收的构建产物 page cache；应用自身匿名内存约 0.6–0.7 GB。它属于同一根因的「副产物」（agent 构建在 MyBuddy cgroup 内产生），也是把 cgroup 数字推高、让监控看起来像泄漏的主要来源。

## 4. 建议（按优先级）

1. **立即降低风险**：
   - 在 `~/.mybuddy/subagent.json` 设置较小的 `maxConcurrency`（例如 2–3），并把「重型命令（cargo/pnpm/tsgo/test）」纳入全局并发门控；100 的默认上限对同时启动多个构建/测试没有保护作用。
   - 运行长构建/测试前，用受限 cgroup 启动测试实例（计划里的 `systemd-run --user --scope -p MemoryHigh=10G -p MemoryMax=12G`）；长期方案是让 agent 的重型 `bash` 子进程进独立 transient scope，让 OOM 只终止构建任务而不是整个 MyBuddy。
2. **保护应用本身**：给 MyBuddy 作用域设置更低的 oomd 优先级 / `ManagedOOMPreference=avoid`（或等效的启动包装），并保证 swap 余量；否则系统再有其它大内存进程时，oomd 仍会按「最大 cgroup」杀掉 MyBuddy。
3. **myplot 侧减重**：降低 debug 信息/测试二进制体积（例如 `debug = 0/1`、`split-debuginfo`，避免 `build.rs` 把 2.6 GB 二进制再复制一份），可显著降低 linker 峰值与 page cache 量。
4. **H2 后续优化（非紧急）**：`SingleResult` 不要把全量 `result.messages` 放进 tool details/主消息；只保留摘要与 `nativeConversationId`，面板按需从 durable 读；避免 `detailsOf()` 每次 `publish()` 都序列化全量历史结果。
5. **补测项**（本次未做，必要时按计划做）：
   - T1/T2：干净实例空载 15 分钟 + 禁用 ONNX 对照（用于把 H3/H5 做成正式数字）；
   - T3a/T3b：只读子代理/受限并发对照（特别是 `maxConcurrency=3` 对 cgroup 峰值的削减幅度）；
   - T4/T5：多任务切换和 Heap Snapshot（如果后续观察到主进程匿名内存持续上涨）。

## 5. 与测试计划对照

| 计划项 | 本次执行 | 结果 |
| --- | --- | --- |
| T0 现网基线 + SQLite 体检 | 部分执行（5 分钟级采样、DB 体检、subagent.json 检查） | cgroup 15.7 GB 中 14.9 GB 为 file cache；mybuddy RSS 1.1 GB；DB 最大单行 4.24 MB；`maxConcurrency` 未配置（默认 100） |
| T1 空载 15 分钟 | 用 2 分钟空载采样代替 | 稳定，无 >2 MB/min 斜率；不足以正式关闭 H5，但无该迹象 |
| T2 ONNX 隔离 | 未执行（检查到当前未映射 `.onnx`） | H3 排除的证据已初步具备 |
| T3a 只读子代理压测 | 未执行 | H2 量级由 DB/内存实测替代，证据不支持其为 GB 级主因 |
| T3b 并发重编译对照 | 未执行 | 17:47 的 oomd 日志 + target 构建物时间线已指向重型构建子进程为触发因素；建议后续按计划在受限 cgroup 内补做 `maxConcurrency=3` 对照 |
| T4 多任务切换 | 未执行 | 无观测支持，但未证实 |
| T5 Heap Snapshot | 未执行（实例未带 `--inspect`） | 无法给出对象级 Retainer；但匿名内存体量已排除 GB 级 JS 滞留 |

> 原始记录随报告一并归档在 `docs/memory-leak-20261218/`：`mybuddy_mem_probe2.sh`、`mybuddy_mem_20261218_194224.csv`、`systemd-oomd-20261218-1747.txt`、`oomd-killed-scope-3860140.txt`。
