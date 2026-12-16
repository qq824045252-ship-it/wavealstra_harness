import { create } from "zustand";
// The production BrowserView runs unchanged; only the surrounding app store is a
// fixture. Browser IPC below is backed by the real native BrowserHost.
export const useAppStore = create<any>((set, get) => ({
  activeTaskId: "one", activeModelId: "fixture", browserSpace: "personal", browserUrlByTask: {}, browserTabByTask: {},
  browserFrameKey: 0, browserNavigationVersion: 0,
  selection: { status: "empty" }, browserPreviousPanelMode: "overview", panelOpen: true, panelMode: "browser",
  setBrowserUrl: (url: string | null) => {
    const s = get(), key = s.activeTaskId ?? "__home__";
    const tabs = { ...s.browserTabByTask };
    delete tabs[key];
    set({ browserSpace: "personal", browserUrlByTask: { ...s.browserUrlByTask, [key]: url ?? "" },
      browserTabByTask: tabs, browserNavigationVersion: s.browserNavigationVersion + 1 });
  },
  refreshBrowser: () => set({ browserFrameKey: get().browserFrameKey + 1 }),
  appendComposer: () => {},
}));
