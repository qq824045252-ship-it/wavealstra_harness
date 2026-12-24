/**
 * 工具栏 ACP 切换按钮：与「+」「工作树」并列的正式工具按钮。
 * 点击展开外部 Agent 列表：点行 = 本轮选用，点 pin = 任务级固定。
 * 数据来源与「+ → 外部 Agent」子菜单一致（共享 externalAgentCatalog 与同一批回调）。
 */
import { useRef } from "react";
import type { ExternalAgentDescriptorDto } from "@shared/external-agent";
import { useDismissOnClickOutside } from "@/hooks/useDismissOnClickOutside";
import { IconBot, IconPin } from "@/components/common/icons";

export interface AcpAgentButtonProps {
  open: boolean;
  onToggle: () => void;
  onClose: () => void;
  agents: ExternalAgentDescriptorDto[];
  loading: boolean;
  /** 本轮瞬态选中的 ACP agent id */
  selectedId?: string | null;
  /** 任务级固定的 ACP agent id */
  pinnedId?: string | null;
  /** 任务已有历史时锁定执行器：只展示当前归属，不再给出切换入口 */
  locked?: boolean;
  disabled?: boolean;
  onSelect: (agent: ExternalAgentDescriptorDto) => void;
  onPin: (agent: ExternalAgentDescriptorDto) => void;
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
  open, onToggle, onClose, agents, loading, selectedId, pinnedId, locked, disabled,
  onSelect, onPin,
}: AcpAgentButtonProps): React.JSX.Element {
  const anchorRef = useRef<HTMLDivElement>(null);
  useDismissOnClickOutside(open, onClose, anchorRef);
  const active = Boolean(selectedId || pinnedId);
  const activeAgent = agents.find((agent) => agent.id === (selectedId ?? pinnedId));
  const activeLabel = activeAgent?.name ?? (selectedId ?? pinnedId) ?? "";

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
            ? `ACP 外部 Agent${active ? `：${activeLabel}` : "（任务已有历史，不能切换）"}`
            : active
              ? `ACP 外部 Agent：${activeLabel}${pinnedId ? "（已固定）" : "（本轮）"}`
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
                <div key={agent.id} className="acp-menu-row">
                  <button
                    type="button"
                    role="menuitem"
                    className={`acp-menu-item${selectedId === agent.id ? " active" : ""}`}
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
                  {agent.available && !locked && (
                    <button
                      type="button"
                      className={`acp-menu-pin${pinnedId === agent.id ? " active" : ""}`}
                      title={`固定到本任务：每轮自动使用 ${agent.name} 并续接会话`}
                      aria-label={`固定外部 Agent ${agent.name} 到本任务`}
                      aria-pressed={pinnedId === agent.id}
                      onClick={() => onPin(agent)}
                    >
                      <IconPin size={13} />
                    </button>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}
