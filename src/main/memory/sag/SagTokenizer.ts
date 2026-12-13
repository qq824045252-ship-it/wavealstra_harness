/**
 * Cross-platform deterministic Chinese + English tokenizer for SAG-Mem-Lite.
 * Uses Node's built-in Intl.Segmenter("zh-CN") (zero native deps, identical on Windows/Linux)
 * plus CJK 2-gram fallback so 2-character Chinese terms always match compound words in FTS5.
 */

const ZH_SEGMENTER = new Intl.Segmenter("zh-CN", { granularity: "word" });

const STOP_WORDS = new Set([
  // Chinese high-frequency function/filler words
  "的", "了", "和", "是", "在", "有", "我", "你", "他", "她", "它", "们",
  "这", "那", "一个", "一些", "什么", "怎么", "如何", "是否", "可以", "一下",
  "这个", "那个", "帮我", "请问", "关于", "现在", "目前", "记得", "之前", "以前",
  "哪里", "哪些", "为什么", "因为", "所以", "但是", "如果", "已经", "还是", "或者",
  "然后", "就是", "不是", "没有", "需要", "应该", "可能", "比较", "非常", "其实",
  "今天", "昨天", "明天", "上周", "下周", "刚才", "最近", "上次", "下次",
  // English high-frequency stopwords
  "the", "and", "for", "that", "this", "with", "from", "have", "has", "had",
  "are", "was", "were", "will", "would", "could", "should", "about", "into",
  "just", "what", "when", "where", "which", "who", "how", "why", "can", "not",
  "you", "your", "our", "their", "they", "them", "been", "being", "also", "then",
]);

const CJK_RUN_RE = /^[\u4e00-\u9fff]+$/u;
const ALNUM_TOKEN_RE = /^[a-z0-9][a-z0-9_.-]{1,}$/i;

function normalizeRaw(text: string): string {
  return text.normalize("NFKC").toLowerCase();
}

/**
 * Produces space-separated tokens for FTS5 `unicode61` indexing.
 * Emits segmented words plus overlapping CJK 2-grams for 3+ char Chinese words.
 */
export function tokenizeForSag(text: string): string {
  const normalized = normalizeRaw(text);
  if (!normalized.trim()) return "";
  const out: string[] = [];
  for (const { segment, isWordLike } of ZH_SEGMENTER.segment(normalized)) {
    if (!isWordLike) continue;
    const token = segment.trim();
    if (!token) continue;
    if (CJK_RUN_RE.test(token)) {
      if (token.length >= 2) {
        out.push(token);
        if (token.length >= 3) {
          for (let i = 0; i <= token.length - 2; i++) {
            out.push(token.slice(i, i + 2));
          }
        }
      }
      continue;
    }
    if (ALNUM_TOKEN_RE.test(token)) {
      out.push(token);
    }
  }
  return out.join(" ");
}

/** Extracts deduplicated, non-stopword query terms for FTS5 BM25 matching. */
export function extractSagQueryTerms(query: string, maxTerms = 16): string[] {
  const normalized = normalizeRaw(query);
  if (!normalized.trim()) return [];
  const terms: string[] = [];
  const seen = new Set<string>();
  const push = (t: string) => {
    if (!t || STOP_WORDS.has(t) || seen.has(t)) return;
    seen.add(t);
    terms.push(t);
  };
  for (const { segment, isWordLike } of ZH_SEGMENTER.segment(normalized)) {
    if (!isWordLike) continue;
    const token = segment.trim();
    if (!token) continue;
    if (CJK_RUN_RE.test(token)) {
      if (token.length >= 2) {
        push(token);
        if (token.length >= 4) {
          for (let i = 0; i <= token.length - 2; i++) {
            push(token.slice(i, i + 2));
          }
        }
      }
    } else if (ALNUM_TOKEN_RE.test(token)) {
      push(token);
    }
    if (terms.length >= maxTerms) break;
  }
  return terms;
}

/**
 * Deterministic zero-LLM seed expansion (SAG-Mem core):
 * extracts high-signal bridge terms (identifiers, models, numbers, distinctive CJK entities)
 * from top Round-1 seed chunks to pull multi-hop cross-session evidence in Round 2.
 */
export function extractSeedExpansionTerms(
  seedTexts: readonly string[],
  excludeTerms: ReadonlySet<string>,
  maxTerms = 6,
): string[] {
  const scores = new Map<string, number>();
  for (const text of seedTexts) {
    const normalized = normalizeRaw(text);
    const localSeen = new Set<string>();
    for (const { segment, isWordLike } of ZH_SEGMENTER.segment(normalized)) {
      if (!isWordLike) continue;
      const token = segment.trim();
      if (!token || STOP_WORDS.has(token) || excludeTerms.has(token) || localSeen.has(token)) continue;
      localSeen.add(token);
      let weight = 0;
      if (ALNUM_TOKEN_RE.test(token)) {
        // Technical identifiers, version tags, model codes, prices/numbers carry strong bridge signal.
        weight = /\d/.test(token) || token.includes("-") || token.includes("_") ? 3.2 : token.length >= 4 ? 2.4 : 1.4;
      } else if (CJK_RUN_RE.test(token) && token.length >= 2 && token.length <= 6) {
        weight = token.length >= 3 ? 2.2 : 1.5;
      }
      if (weight > 0) {
        scores.set(token, (scores.get(token) ?? 0) + weight);
      }
    }
  }
  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length || a[0].localeCompare(b[0]))
    .slice(0, maxTerms)
    .map(([term]) => term);
}
