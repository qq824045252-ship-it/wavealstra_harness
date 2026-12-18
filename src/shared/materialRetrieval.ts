export type MaterialRetrievalMode = "keyword" | "hybrid";
export type MaterialRetrievalScope = { kind: "space" | "project"; id: string };

export interface MaterialRetrievalSettings {
  mode: MaterialRetrievalMode;
  decisionModel: string | null;
}

export interface MaterialRetrievalScopeSettings {
  override: MaterialRetrievalMode | null;
  effective: MaterialRetrievalMode;
  source: "global" | MaterialRetrievalScope["kind"];
  sourceId: string | null;
}

export const MaterialRetrievalIpc = {
  getSettings: "material-retrieval:get-settings",
  setSettings: "material-retrieval:set-settings",
  getScope: "material-retrieval:get-scope",
  setScope: "material-retrieval:set-scope",
  test: "material-retrieval:test",
} as const;

/** 只读自检点：向量化、混合检索、决策模型连通性。 */
export type MaterialRetrievalTestTarget = "embedding" | "hybrid" | "sag2";
export const MATERIAL_RETRIEVAL_TEST_TARGETS: readonly MaterialRetrievalTestTarget[] = ["embedding", "hybrid", "sag2"];

export interface MaterialRetrievalTestDetail {
  label: string;
  ok: boolean;
  detail: string;
}

export interface MaterialRetrievalTestResult {
  target: MaterialRetrievalTestTarget;
  ok: boolean;
  durationMs: number;
  summary: string;
  details: MaterialRetrievalTestDetail[];
  /** 同一自检项正在跑时复用进行中的结果：UI 要说明「这是复用，不是第二次实测」。 */
  reused?: boolean;
}

export interface MaterialRetrievalApi {
  getSettings(): Promise<MaterialRetrievalSettings>;
  setSettings(settings: Partial<MaterialRetrievalSettings>): Promise<MaterialRetrievalSettings>;
  getScope(scope: MaterialRetrievalScope): Promise<MaterialRetrievalScopeSettings>;
  setScope(scope: MaterialRetrievalScope, mode: MaterialRetrievalMode | null): Promise<MaterialRetrievalScopeSettings>;
  /** 只读探针：绝不改设置、绝不动索引。 */
  test(target: MaterialRetrievalTestTarget): Promise<MaterialRetrievalTestResult>;
}
