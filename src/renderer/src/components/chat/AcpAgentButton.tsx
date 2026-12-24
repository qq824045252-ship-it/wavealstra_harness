/**
 * 工具栏 ACP 切换按钮：与「+」「工作树」并列的正式工具按钮。
 * 点击展开外部 Agent 列表：点行 = 选中即常驻（写入任务级 ACP，每轮自动续接）。
 * 数据来源与「+ → 外部 Agent」子菜单一致（共享 externalAgentCatalog 与同一批回调）。
 */
import { useRef } from "react";
import type { ExternalAgentDescriptorDto } from "@shared/external-agent";
import { useDismissOnClickOutside } from "@/hooks/useDismissOnClickOutside";
import { IconBot } from "@/components/common/icons";

export interface AcpAgentButtonProps {
  open: boolean;
  onToggle: () => void;
  onClose: () => void;
  agents: ExternalAgentDescriptorDto[];
  loading: boolean;
  /** 当前常驻 ACP agent id */
  selectedId?: string | null;
  /** 选中 ACP 后锁定执行器：只展示当前归属，不再给出切换/退出入口 */
  locked?: boolean;
  disabled?: boolean;
  onSelect: (agent: ExternalAgentDescriptorDto) => void;
}

function selectedModelLabel(agent: ExternalAgentDescriptorDto): string | undefined {
  const selections = agent.configSelections;
  const options = agent.configOptions;
  if (!selections || !options?.length) return undefined;
  const option = options.find((item) => item.category === "model") ?? options.find((item) => item.id === "model");
  if (!option || option.type !== "select") return undefined;
  const saved = selections[option.id];
  if (typeof saved !== "string" || !saved) return undefined;
  return option.options?.find((item) => item.value === saved)?.name ?? saved;
}

export default function AcpAgentButton({
  open, onToggle, onClose, agents, loading, selectedId, locked, disabled,
  onSelect,
}: AcpAgentButtonProps): React.JSX.Element {
  const anchorRef = useRef<HTMLDivElement>(null);
  useDismissOnClickOutside(open, onClose, anchorRef);
  const active = Boolean(selectedId);
  const activeAgent = agents.find((agent) => agent.id === selectedId);
  const activeLabel = activeAgent?.name ?? selectedId ?? "";

  return (
    <div className="input-popup-anchor acp-tool-anchor" ref={anchorRef}>
      <button
        type="button"
        className={`input-tool-btn acp-trigger${active ? " active" : ""}`}
        aria-label={active ? `ACP 外部 Agent：${activeLabel}` : "选择 ACP 外部 Agent"}
        aria-description={locked ? "任务已有历史，不能切换执行器" : undefined}
        aria-pressed={active}
        aria-disabled={locked || disabled || undefined}
        title={
          locked
            ? `ACP 外部 Agent${active ? `：${activeLabel}` : "（已锁定，不能切换）"}`
            : active
              ? `ACP 外部 Agent：${activeLabel}（常驻）`
              : "选择 ACP 外部 Agent"
        }
        disabled={Boolean(disabled || locked)}
        onClick={() => {
          if (locked) return;
          onToggle();
        }}
      >
        <IconBot size={16} />
      </button>
      {open && (
        <div className="input-popup acp-menu" role="menu">
          {loading && agents.length === 0 ? (
            <div className="acp-menu-empty">正在检测本机 ACP Runtime…</div>
          ) : agents.length === 0 ? (
            <div className="acp-menu-empty">未检测到 ACP 外部 Agent</div>
          ) : (
            agents.map((agent) => {
              const model = selectedModelLabel(agent);
              const status = agent.available ? (agent.availability === "adapter" ? "ACP 适配器" : "ACP") : "未就绪";
              const description = model ? `${status} · ${model}` : status;
              return (
                <button
                  key={agent.id}
                  type="button"
                  role="menuitem"
                  className={`acp-menu-item acp-menu-row${selectedId === agent.id ? " active" : ""}`}
                  disabled={!agent.available}
                  title={agent.detail || agent.commandLabel}
                  onClick={() => {
                    if (!agent.available) return;
                    onSelect(agent);
                  }}
                >
                  <span className="acp-menu-name">{agent.name}</span>
                  <span className="acp-menu-meta" title={description}>{description}</span>
                </button>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}
