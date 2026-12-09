// Browser API used at store initialization; DOM-only regression has no media engine.
window.matchMedia ??= (() => ({matches:false,media:'',onchange:null,addListener(){},removeListener(){},addEventListener(){},removeEventListener(){},dispatchEvent(){return true;}})) as typeof window.matchMedia;

// LinkeDOM has no layout engine, so it cannot ship ResizeObserver. The real
// renderer (Chromium in Electron) always has it; WorkspaceDetail's navigation
// reveal observes its own nav without a feature check. Stub the browser API so
// this fixture exercises the same component tree instead of crashing on a
// missing global.
if (typeof globalThis.ResizeObserver === 'undefined') {
  Object.assign(globalThis, { ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } });
}
