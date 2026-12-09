// The gateway runner executes tsc-compiled entries, but workspace packages such
// as @mybuddy/shared/icons resolve to source .tsx at runtime and tsc treats
// files reached through node_modules package exports as external, so it never
// emits them. Reuse the maintained tsgo UI loader, which resolves and
// esbuild-transpiles source .ts/.tsx (see commit 95ffcb96), instead of keeping
// a second loader that Node 26 cannot satisfy.
import './tsgo-ui-hooks.mjs';
