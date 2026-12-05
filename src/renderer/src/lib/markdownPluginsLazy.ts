import { useEffect, useMemo, useState } from "react";
import type ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

type RemarkPlugins = NonNullable<React.ComponentProps<typeof ReactMarkdown>["remarkPlugins"]>;
type RehypePlugins = NonNullable<React.ComponentProps<typeof ReactMarkdown>["rehypePlugins"]>;
type PluginEntry = RemarkPlugins[number];
type RehypeEntry = RehypePlugins[number];

const MATH_DELIMITER_RE = /(^|[^\\])\$|\\\(|\\\[/;
const CODE_FENCE_RE = /```|~~~/;

export function hasMathDelimiter(text: string): boolean {
  return MATH_DELIMITER_RE.test(text);
}

export function hasCodeFence(text: string): boolean {
  return CODE_FENCE_RE.test(text);
}

let mathCache: { remarkMath: PluginEntry; rehypeKatex: RehypeEntry } | null = null;
let mathLoading: Promise<{ remarkMath: PluginEntry; rehypeKatex: RehypeEntry }> | null = null;
let highlightCache: RehypeEntry | null = null;
let highlightLoading: Promise<RehypeEntry> | null = null;
let katexCssLoaded: Promise<unknown> | null = null;

export function loadKatexCss(): Promise<unknown> {
  if (!katexCssLoaded) {
    katexCssLoaded = import("katex/dist/katex.min.css");
  }
  return katexCssLoaded;
}

export function loadMathPlugins(): Promise<{ remarkMath: PluginEntry; rehypeKatex: RehypeEntry }> {
  if (mathCache) return Promise.resolve(mathCache);
  if (!mathLoading) {
    mathLoading = Promise.all([
      import("remark-math"),
      import("rehype-katex"),
      loadKatexCss().catch(() => undefined),
    ]).then(([rm, rk]) => {
      mathCache = { remarkMath: rm.default as PluginEntry, rehypeKatex: rk.default as RehypeEntry };
      return mathCache;
    }).catch((error) => {
      mathLoading = null;
      throw error;
    });
  }
  return mathLoading;
}

export function loadHighlightPlugin(): Promise<RehypeEntry> {
  if (highlightCache) return Promise.resolve(highlightCache);
  if (!highlightLoading) {
    highlightLoading = import("rehype-highlight").then((mod) => {
      highlightCache = mod.default as RehypeEntry;
      return highlightCache;
    }).catch((error) => {
      highlightLoading = null;
      throw error;
    });
  }
  return highlightLoading;
}

/**
 * Loads remark-math / rehype-katex and rehype-highlight strictly on demand
 * when the markdown text contains math delimiters or fenced code blocks.
 * Renders immediately without blocking; upgrades seamlessly once loaded.
 */
export function useLazyMarkdownPlugins(source: string): {
  remarkPlugins: RemarkPlugins;
  rehypePlugins: RehypePlugins;
} {
  const needsMath = hasMathDelimiter(source);
  const needsCode = hasCodeFence(source);
  const [mathReady, setMathReady] = useState(() => Boolean(mathCache));
  const [highlightReady, setHighlightReady] = useState(() => Boolean(highlightCache));

  useEffect(() => {
    if (!needsMath || mathCache) return;
    let active = true;
    void loadMathPlugins().then(() => {
      if (active) setMathReady(true);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [needsMath]);

  useEffect(() => {
    if (!needsCode || highlightCache) return;
    let active = true;
    void loadHighlightPlugin().then(() => {
      if (active) setHighlightReady(true);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [needsCode]);

  const remarkPlugins = useMemo<RemarkPlugins>(
    () => (needsMath && mathReady && mathCache ? [remarkGfm, mathCache.remarkMath] : [remarkGfm]),
    [needsMath, mathReady],
  );
  const rehypePlugins = useMemo<RehypePlugins>(() => {
    const plugins: RehypeEntry[] = [];
    if (needsMath && mathReady && mathCache) plugins.push(mathCache.rehypeKatex);
    if (needsCode && highlightReady && highlightCache) plugins.push(highlightCache);
    return plugins;
  }, [needsMath, mathReady, needsCode, highlightReady]);

  return { remarkPlugins, rehypePlugins };
}
