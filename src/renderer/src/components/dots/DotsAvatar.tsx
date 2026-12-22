import { useSyncExternalStore } from "react";
import { BloubBot, POSES, type BloubBotProps, type StateId } from "@meowsora/bloub-react";
import { dotsAvatarPreset } from "@shared/dots-avatar";
import { IconDots } from "@/components/common/icons";
import { useDotsActivity } from "@/lib/dotsActivityFeed";
import { useAppStore } from "@/store/appStore";

export interface DotsAvatarProps {
  variant: "header" | "hero";
  busy?: boolean;
  failed?: boolean;
}

export interface DotsAvatarStateInput {
  busy?: boolean;
  failed?: boolean;
  activities?: readonly { state: string }[];
}

/** 纯状态映射：流式/执行中优先，其次等待回复，再其次受阻/失败，最后回到 idle。 */
export function resolveDotsAvatarState({ busy = false, failed = false, activities = [] }: DotsAvatarStateInput): StateId {
  if (busy) return "thinking";
  if (activities.some(item => item.state === "waiting")) return "notify";
  if (failed || activities.some(item => item.state === "blocked")) return "alert";
  return "idle";
}

function subscribeReducedMotion(onChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const query = window.matchMedia("(prefers-reduced-motion: reduce)");
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

function readReducedMotion(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** Dots 的 Bloub 头像：只走主入口（不引入 plush 贴图），跟随主题与减弱动态偏好。 */
export function DotsAvatar({ variant, busy = false, failed = false }: DotsAvatarProps): React.JSX.Element {
  const theme = useAppStore(state => state.theme);
  const avatarPreset = useAppStore(state => state.dotsAvatar);
  const activities = useDotsActivity().items;
  const reducedMotion = useSyncExternalStore(subscribeReducedMotion, readReducedMotion, () => false);
  const state = resolveDotsAvatarState({ busy, failed, activities });
  const hero = variant === "hero";
  const preset = dotsAvatarPreset(avatarPreset);
  if (preset.id === "classic") {
    return <span
      className={`dots-avatar dots-avatar-${variant} dots-avatar-classic is-${state}`}
      style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", flex: "0 0 auto" }}
      role="img"
      aria-label="MyBuddy Dots"
    >
      <IconDots size={hero ? 36 : 22} />
    </span>;
  }
  const color = preset.color ?? (theme === "dark" ? "#cfd6df" : "#1f242b");
  return <BloubBot
    className={`dots-avatar dots-avatar-${variant} is-${state}`}
    style={{ display: "block", flex: "0 0 auto" }}
    state={state}
    shape={(preset.shape ?? "circle") as BloubBotProps["shape"]}
    expression={state === "idle" ? (preset.expression ?? undefined) as BloubBotProps["expression"] : undefined}
    color={color}
    paper="var(--bg)"
    size={hero ? 68 : 26}
    follow={hero}
    fps={30}
    frozenAt={reducedMotion ? POSES[state] : undefined}
    ariaLabel="MyBuddy Dots"
  />;
}
