/**
 * ChatView 任务切换贴底、异步增高跟随与「回到底部」回归测试。
 *
 * 覆盖：
 * 1. 首次打开长任务落到真正底部（scrollHeight - clientHeight），而非钉在最后一条提问顶部。
 * 2. 图片 / 产物卡片加载导致列表高度二次增长后，ResizeObserver 自动维持贴底。
 * 3. 用户主动上滑后立刻断开贴底跟随并显示「回到底部」按钮，后续高度增长不再拖拽视口。
 * 4. 点击「回到底部」按钮无条件滚到最底端并恢复异步增高跟随。
 * 5. 上滑停在中间后切换任务再切回，仍然默认落到底部，不被旧的中间位置缓存锁死。
 * 6. 显式通知跳转目标（notificationMessageTarget）不受 firstOpen 贴底覆盖。
 */
import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import React, { act } from "react";
import type { Task } from "../src/renderer/src/types";

const { window, document } = parseHTML("<html><body><div id='root'></div></body></html>");

class MockResizeObserver {
  static instances: MockResizeObserver[] = [];
  readonly observed = new Set<Element>();
  disconnected = false;
  constructor(private readonly callback: ResizeObserverCallback) {
    MockResizeObserver.instances.push(this);
  }
  observe(target: Element): void {
    this.observed.add(target);
  }
  unobserve(target: Element): void {
    this.observed.delete(target);
  }
  disconnect(): void {
    this.disconnected = true;
    this.observed.clear();
  }
  static trigger(target: Element): void {
    for (const instance of [...MockResizeObserver.instances]) {
      if (!instance.disconnected && instance.observed.has(target)) {
        instance.callback([], instance as unknown as ResizeObserver);
      }
    }
  }
}

Object.assign(globalThis, {
  window,
  document,
  HTMLElement: window.HTMLElement,
  HTMLDivElement: window.HTMLDivElement,
  HTMLButtonElement: window.HTMLButtonElement,
  HTMLTextAreaElement: window.HTMLTextAreaElement,
  HTMLDetailsElement: window.HTMLDetailsElement,
  Node: window.Node,
  Element: window.Element,
  Event: window.Event,
  MouseEvent: window.MouseEvent,
  KeyboardEvent: window.KeyboardEvent,
  CustomEvent: window.CustomEvent,
  ResizeObserver: MockResizeObserver,
  MutationObserver: class {
    observe(): void {}
    disconnect(): void {}
    takeRecords(): MutationRecord[] { return []; }
  },
  requestAnimationFrame: (cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  },
  cancelAnimationFrame: () => {},
  getComputedStyle: () => ({
    paddingBottom: "0px",
    overflowY: "visible",
    getPropertyValue: () => "",
  }),
  localStorage: {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
  },
  IS_REACT_ACT_ENVIRONMENT: true,
});

Object.assign(window, {
  ResizeObserver: MockResizeObserver,
  requestAnimationFrame: globalThis.requestAnimationFrame,
  cancelAnimationFrame: globalThis.cancelAnimationFrame,
  getComputedStyle: globalThis.getComputedStyle,
  matchMedia: () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }),
  api: {
    agent: {
      loadTaskHistory: async () => ({ messages: [] }),
      listTaskUserQuestions: async () => ({ questions: [] }),
      getModeProfile: async () => null,
      listExternalAgents: async () => [],
      getTaskRecovery: async () => null,
      listDiagnostics: async () => [],
    },
    db: {
      listTasks: async () => [],
    },
    dots: {
      listDelegations: async () => [],
      getTaskDelivery: async () => null,
      listTracked: async () => [],
      onChanged: () => () => {},
      onDelegationsChanged: () => () => {},
      onReport: () => () => {},
      report: async () => null,
    },
    mcp: {
      listServers: async () => [],
    },
    browser: {
      onLoginNotice: () => () => {},
    },
  },
});

if (!window.HTMLElement.prototype.focus) {
  window.HTMLElement.prototype.focus = () => {};
}

function makeTask(id: string, userIds: [string, string]): Task {
  return {
    id,
    title: `Task ${id}`,
    updatedAt: 1000,
    status: "completed",
    welcomeMode: "general",
    messages: [
      {
        id: userIds[0],
        role: "user",
        createdAt: 100,
        blocks: [{ type: "text", text: `第一轮提问 ${id}` }],
      },
      {
        id: `${id}-a1`,
        role: "assistant",
        createdAt: 150,
        blocks: [],
        finalBlocks: [{ type: "text", text: `第一轮长回复 ${id}` }],
      },
      {
        id: userIds[1],
        role: "user",
        createdAt: 200,
        blocks: [{ type: "text", text: `最后一条提问 ${id}` }],
      },
      {
        id: `${id}-a2`,
        role: "assistant",
        createdAt: 300,
        blocks: [],
        finalBlocks: [{ type: "text", text: `最后一条超长助手回复（含图片与产物报告） ${id}` }],
      },
    ],
  };
}

async function main(): Promise<void> {
  const { createRoot } = await import("react-dom/client");
  const { useAppStore } = await import("../src/renderer/src/store/appStore");
  const { default: ChatView } = await import("../src/renderer/src/components/chat/ChatView");

  const taskA = makeTask("task-a", ["a-u1", "a-u2"]);
  const taskB = makeTask("task-b", ["b-u1", "b-u2"]);

  useAppStore.setState({
    activeTaskId: "task-a",
    tasks: [taskA, taskB],
    spaces: [],
    experts: [],
    connectors: [],
    notificationMessageTarget: undefined,
    answerRuleTurnTarget: undefined,
    chatLatestTarget: undefined,
  });

  // 模拟滚动容器与消息节点几何尺寸：
  // 视口高 600；初始 scrollHeight 3000（最大 scrollTop = 2400）；
  // 最后一条用户消息位于 y = 1200（若错误调用 pinUserMessageToTop 会停在中间 ~1192 而非 2400）。
  let currentScrollHeight = 3000;
  const clientHeight = 600;
  const scrollTopByEl = new WeakMap<Element, number>();

  const attachGeometry = (el: HTMLElement): void => {
    Object.defineProperty(el, "clientHeight", { configurable: true, get: () => clientHeight });
    Object.defineProperty(el, "clientTop", { configurable: true, get: () => 0 });
    Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => currentScrollHeight });
    Object.defineProperty(el, "scrollTop", {
      configurable: true,
      get: () => scrollTopByEl.get(el) ?? 0,
      set: (value: number) => {
        const clamped = Math.max(0, Math.min(value, Math.max(0, currentScrollHeight - clientHeight)));
        scrollTopByEl.set(el, clamped);
      },
    });
    el.getBoundingClientRect = () => ({
      top: 0,
      bottom: clientHeight,
      left: 0,
      right: 800,
      width: 800,
      height: clientHeight,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
  };

  const originalCreateElement = document.createElement.bind(document);
  document.createElement = ((tagName: string, options?: ElementCreationOptions) => {
    const node = originalCreateElement(tagName, options) as HTMLElement;
    const origSetAttr = node.setAttribute.bind(node);
    node.setAttribute = (name: string, value: string) => {
      origSetAttr(name, value);
      if (name === "class" && value.split(/\s+/).includes("message-scroll")) {
        attachGeometry(node);
      }
    };
    const origGetRect = node.getBoundingClientRect?.bind(node);
    node.getBoundingClientRect = () => {
      const id = node.id;
      if (id === "msg-a-u1" || id === "msg-b-u1") {
        const scroller = document.querySelector<HTMLElement>(".message-scroll");
        const st = scroller?.scrollTop ?? 0;
        return { top: 200 - st, bottom: 260 - st, left: 0, right: 800, width: 800, height: 60, x: 0, y: 200 - st, toJSON: () => ({}) };
      }
      if (id === "msg-a-u2" || id === "msg-b-u2") {
        const scroller = document.querySelector<HTMLElement>(".message-scroll");
        const st = scroller?.scrollTop ?? 0;
        return { top: 1200 - st, bottom: 1260 - st, left: 0, right: 800, width: 800, height: 60, x: 0, y: 1200 - st, toJSON: () => ({}) };
      }
      return origGetRect
        ? origGetRect()
        : { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) };
    };
    return node;
  }) as typeof document.createElement;

  const root = createRoot(document.getElementById("root")!);
  await act(async () => {
    root.render(<ChatView />);
  });

  const scroller = document.querySelector<HTMLElement>(".message-scroll");
  const list = document.querySelector<HTMLElement>(".message-list");
  assert(scroller, "message-scroll container must mount");
  assert(list, "message-list container must mount");

  // 1. 首次打开普通长任务：必须落到真正底部 2400，而非最后提问的中间位置 1192
  assert.equal(scroller.scrollTop, 2400, "首次打开长任务必须贴到底部而非停在最后一条提问顶部");
  assert.equal(document.querySelector(".jump-to-bottom"), null, "贴底状态下不显示回到底部按钮");

  // 2. 异步图片 / 产物卡片加载撑高列表：ResizeObserver 自动维持贴底
  currentScrollHeight = 4200;
  await act(async () => {
    MockResizeObserver.trigger(list);
  });
  assert.equal(scroller.scrollTop, 3600, "列表高度二次增长后必须继续保持贴底");

  // 3. 用户主动上滑：断开贴底跟随、显示「回到底部」按钮，后续高度增长不得把视口拽回底部
  await act(async () => {
    const wheelEvent = new window.Event("wheel", { bubbles: true, cancelable: true });
    Object.assign(wheelEvent, { deltaY: -120 });
    scroller.dispatchEvent(wheelEvent);
    scroller.scrollTop = 1000;
    scroller.dispatchEvent(new window.Event("scroll"));
  });
  const jumpBtn = document.querySelector<HTMLButtonElement>(".jump-to-bottom");
  assert(jumpBtn, "用户上滑离开底部后必须显示「回到底部」按钮");
  currentScrollHeight = 4800;
  await act(async () => {
    MockResizeObserver.trigger(list);
  });
  assert.equal(scroller.scrollTop, 1000, "用户主动上滑后高度增长不得强行拽回底部");

  // 4. 点击「回到底部」：无条件滚到最底端 4200，并恢复异步增高跟随
  await act(async () => {
    jumpBtn.click();
  });
  assert.equal(scroller.scrollTop, 4200, "点击回到底部必须直接落到真正底端而非最后提问顶部");
  assert.equal(document.querySelector(".jump-to-bottom"), null, "回到底部后按钮隐藏");
  currentScrollHeight = 5400;
  await act(async () => {
    MockResizeObserver.trigger(list);
  });
  assert.equal(scroller.scrollTop, 4800, "点击回到底部后列表再增高仍维持贴底");

  // 5. 在 Task A 上滑到中间位置，切到 Task B 再切回 Task A：两次切换都必须直接落到底部
  await act(async () => {
    const wheelEvent = new window.Event("wheel", { bubbles: true, cancelable: true });
    Object.assign(wheelEvent, { deltaY: -120 });
    scroller.dispatchEvent(wheelEvent);
    scroller.scrollTop = 900;
    scroller.dispatchEvent(new window.Event("scroll"));
  });
  assert.equal(scroller.scrollTop, 900);

  currentScrollHeight = 3600;
  await act(async () => {
    useAppStore.setState({ activeTaskId: "task-b" });
  });
  assert.equal(scroller.scrollTop, 3000, "切换到 Task B 必须落到底部");

  currentScrollHeight = 5400;
  await act(async () => {
    useAppStore.setState({ activeTaskId: "task-a" });
  });
  assert.equal(scroller.scrollTop, 4800, "切回 Task A 必须默认落到底部，不得恢复旧的中间位置 900");

  // 6. 显式通知跳转：切到 Task B 且带 notificationMessageTarget 时，应跳到目标消息而非被 firstOpen 贴底覆盖
  currentScrollHeight = 3600;
  await act(async () => {
    useAppStore.setState({
      activeTaskId: "task-b",
      notificationMessageTarget: { taskId: "task-b", messageId: "b-u1" },
    });
  });
  assert.equal(scroller.scrollTop, 192, "显式通知跳转必须定位到目标消息（200 - TURN_TOP_OFFSET=8）");
  assert.equal(useAppStore.getState().notificationMessageTarget, undefined, "通知目标定位完成后应清除");

  await act(async () => {
    root.unmount();
  });
  console.log("PASS ChatView task-switch scroll-to-latest: firstOpen bottom, async ResizeObserver follow, user scroll-up release, jump-to-bottom button, no stale middle restore, explicit notification jump");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
