import type { BotWorkspaceConversationDto, BotWorkspaceRequestDto } from '@shared/bot-workspace-navigation';
import { activateWorkspaceRequest, type WorkspaceRequestSelection } from '@/lib/workspace-request-selection';
import { useAppStore } from '@/store/appStore';

export function openWorkspaceRequest(request: WorkspaceRequestSelection, _countVisit = true): void {
  activateWorkspaceRequest(request, spaceId => useAppStore.getState().openWorkspaceDetail(spaceId));
}
export { clearWorkspaceRequest, selectedWorkspaceRequest } from "@/lib/workspace-request-selection";
export const foregroundStatus = (status: BotWorkspaceRequestDto['status']): string => ({
  queued: '排队中', running: '回复中', completed: '已回复', failed: '失败', cancelled: '已停止', unknown: '状态待核实',
})[status];

/** Historical Bot workspace navigation is retired; callers keep an empty read-only projection. */
export function useBotWorkspaceNavigation(): {
  requests: BotWorkspaceRequestDto[]; conversations: BotWorkspaceConversationDto[]; error: string;
} {
  return { requests: [], conversations: [], error: '' };
}
