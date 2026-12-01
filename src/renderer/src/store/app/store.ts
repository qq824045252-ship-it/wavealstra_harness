import { createAppStore } from "./createAppStore";

const app = createAppStore();
export const useAppStore = app.useAppStore;
export const appSelectors = app.appSelectors;
export const appContext = app.context;
