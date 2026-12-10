import { withAbortSignal } from "@earendil-works/chord/context";
import { ExecutionError } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { BashInactivityError, runBashWithInactivityTimeout } from "../../platform/bash-inactivity";
import { DEFAULT_SHELL_INACTIVITY_MS } from "../../../shared/shell-inactivity";

/** Pi 的 `NodeExecutionEnv` 构造参数（接口不能 extends 索引访问类型，所以先取别名）。 */
type NodeExecutionEnvOptions = ConstructorParameters<typeof NodeExecutionEnv>[0];

export type DurableExecutionEnvOptions = NodeExecutionEnvOptions & {
  /**
   * 命令静默超时的同步 getter（毫秒，`0` = 不限制）。
   * 每次 exec 重新读取，运行中改设置即时生效；缺省用宿主默认 120 秒。
   */
  shellInactivityMs?: () => number;
};

export class DurableExecutionEnv extends NodeExecutionEnv {
  private readonly shellInactivityMs?: () => number;

  constructor(options: DurableExecutionEnvOptions) {
    super(options);
    this.shellInactivityMs = options.shellInactivityMs;
  }

  override async exec(...[command, options, context]: Parameters<NodeExecutionEnv["exec"]>): ReturnType<NodeExecutionEnv["exec"]> {
    // Pi runs Bash through the configured shell. PowerShell and direct executables use argv.
    if (typeof command !== "string") return super.exec(command, options, context);
    try {
      return await runBashWithInactivityTimeout(context.abortSignal, (signal, onOutput) => super.exec(command, {
        ...options,
        onOutput: (chunk, outputContext, info) => {
          if (signal.aborted) return;
          if (chunk) onOutput();
          options?.onOutput?.(chunk, outputContext, info);
        },
      }, withAbortSignal(signal, context)), this.shellInactivityMs?.() ?? DEFAULT_SHELL_INACTIVITY_MS);
    } catch (error) {
      if (!(error instanceof BashInactivityError)) throw error;
      return { ok: false, error: new ExecutionError("unknown", error.message, error) };
    }
  }
}
