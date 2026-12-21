function tokenizeEnglish(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9%.'-]+/g, " ")
    .trim()
    .split(/\s+/)
    .map((token) => token.replace(/^[.'-]+|[.'-]+$/g, ""))
    .filter(Boolean);
}

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost,
      );
    }
  }
  return dp[m][n];
}

/** Computes Word Error Rate (WER) and accuracy between reference and hypothesis English transcripts. */
export function computeWer(reference, hypothesis) {
  const refTokens = tokenizeEnglish(reference);
  const hypTokens = tokenizeEnglish(hypothesis);
  if (refTokens.length === 0) {
    return {
      wer: hypTokens.length === 0 ? 0 : 1,
      wordAccuracy: hypTokens.length === 0 ? 1 : 0,
      referenceWords: 0,
      editDistance: hypTokens.length,
    };
  }
  const distance = levenshtein(refTokens, hypTokens);
  const wer = distance / refTokens.length;
  return {
    wer: Number(wer.toFixed(4)),
    wordAccuracy: Number(Math.max(0, 1 - wer).toFixed(4)),
    referenceWords: refTokens.length,
    editDistance: distance,
  };
}

function normalizeForBigrams(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[\s，。！？、；：（）()【】《》“”‘’"'.,!?;:\-–—]+/g, "");
}

function charBigrams(text) {
  const normalized = normalizeForBigrams(text);
  const counts = new Map();
  if (normalized.length === 0) return { counts, total: 0 };
  if (normalized.length === 1) {
    counts.set(normalized, 1);
    return { counts, total: 1 };
  }
  let total = 0;
  for (let i = 0; i < normalized.length - 1; i++) {
    const gram = normalized.slice(i, i + 2);
    counts.set(gram, (counts.get(gram) ?? 0) + 1);
    total++;
  }
  return { counts, total };
}

/** Computes character bigram F1 (well-suited for Simplified Chinese translation quality). */
export function computeCharBigramF1(reference, hypothesis) {
  const ref = charBigrams(reference);
  const hyp = charBigrams(hypothesis);
  if (ref.total === 0 && hyp.total === 0) {
    return { precision: 1, recall: 1, f1: 1 };
  }
  if (ref.total === 0 || hyp.total === 0) {
    return { precision: 0, recall: 0, f1: 0 };
  }
  let overlap = 0;
  for (const [gram, count] of hyp.counts.entries()) {
    const refCount = ref.counts.get(gram) ?? 0;
    overlap += Math.min(count, refCount);
  }
  const precision = overlap / hyp.total;
  const recall = overlap / ref.total;
  const f1 =
    precision + recall === 0
      ? 0
      : (2 * precision * recall) / (precision + recall);
  return {
    precision: Number(precision.toFixed(4)),
    recall: Number(recall.toFixed(4)),
    f1: Number(f1.toFixed(4)),
  };
}

/** Computes preservation rate for required technical terms, numbers, and equations. */
export function computeTermRetention(requiredTerms, text) {
  const terms = Array.isArray(requiredTerms) ? requiredTerms : [];
  if (terms.length === 0) {
    return { score: 1, matched: [], missing: [] };
  }
  const haystack = String(text || "").toLowerCase();
  const matched = [];
  const missing = [];
  for (const term of terms) {
    const needle = String(term).toLowerCase();
    if (haystack.includes(needle)) matched.push(term);
    else missing.push(term);
  }
  return {
    score: Number((matched.length / terms.length).toFixed(4)),
    matched,
    missing,
  };
}
