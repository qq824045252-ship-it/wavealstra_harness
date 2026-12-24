/**
 * ACP 路由下的模型选择菜单：只列该 ACP Agent 声明的模型，
 * 不显示 MyBuddy 自带模型、不显示思考偏好与自定义模型配置。
 * 有无模型 / 未连接时的兜底文案由调用方（ChatInput）在同处传入。
 */
import { IconBrain, IconCheck } from "@/components/common/icons";
import type { ModelConfig } from "@/types";
import { useDismissOnClickOutside } from "@/hooks/useDismissOnClickOutside";
import { useRef } from "react";

export interface AcpModelMenuProps {
  models: ModelConfig[];
  modelId: string;
  /** 兜底文案：无模型 / 未连接 / 未就绪 */
  emptyLabel: string;
  agentName: string;
  onSelect: (modelId: string) => void;
  onClose: () => void;
}

export function AcpModelMenu({ models, modelId, emptyLabel, agentName, onSelect, onClose }: AcpModelMenuProps): React.JSX.Element {
  const popupRef = useRef<HTMLDivElement>(null);
  useDismissOnClickOutside(true, onClose, popupRef);
  return (
    <div className="input-popup model-popup acp-model-popup" role="listbox" aria-label={`选择模型（${agentName}）`} ref={popupRef}>
      <div className="acp-model-header" title={agentName}>{agentName} 的模型</div>
      <div className="model-options">
        {models.length === 0 ? (
          <div className="acp-model-empty">{emptyLabel}</div>
        ) : (
          models.map((model) => {
            const selected = model.id === modelId;
            return (
              <button
                key={model.id}
                type="button"
                role="option"
                aria-selected={selected}
                className={`model-option${selected ? " active" : ""}`}
                title={model.name}
                onClick={() => {
                  onSelect(model.id);
                  onClose();
                }}
              >
                <IconBrain size={16} />
                <span className="model-option-name">{model.name}</span>
                {selected && <IconCheck size={14} className="model-option-check" />}
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}
