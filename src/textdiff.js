// Word-level text diffing used to isolate the *added* text in a changed
// description. Classification runs on added text only: prose that was already
// there (and presumably already reviewed) must not re-fire on every diff.

export function tokenizeWords(text) {
  return String(text ?? '').split(/\s+/).filter(Boolean);
}

/** Jaccard similarity over word sets. 1 means identical vocabularies. */
export function similarity(before, after) {
  const a = new Set(tokenizeWords(before));
  const b = new Set(tokenizeWords(after));
  if (a.size === 0 && b.size === 0) return 1;
  let intersection = 0;
  for (const token of a) if (b.has(token)) intersection++;
  const union = a.size + b.size - intersection;
  return union === 0 ? 1 : intersection / union;
}

/**
 * Diff two texts at word level via LCS.
 * Returns { addedText, removedText, addedTokens, removedTokens, similarity }.
 * Falls back to a multiset difference for very large inputs.
 */
export function diffWords(before = '', after = '') {
  const A = tokenizeWords(before);
  const B = tokenizeWords(after);
  const sim = similarity(before, after);

  if (A.length === 0 || B.length === 0 || A.length * B.length > 2_000_000) {
    const counts = new Map();
    for (const t of A) counts.set(t, (counts.get(t) ?? 0) - 1);
    const addedTokens = [];
    for (const t of B) {
      const n = counts.get(t) ?? 0;
      if (n < 0) counts.set(t, n + 1);
      else addedTokens.push(t);
    }
    const removedTokens = [];
    for (const [token, n] of counts) {
      for (let i = 0; i < -n; i++) removedTokens.push(token);
    }
    return {
      addedText: addedTokens.join(' '),
      removedText: removedTokens.join(' '),
      addedTokens,
      removedTokens,
      similarity: sim,
    };
  }

  const n = A.length;
  const m = B.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const ops = []; // forward operations: {type:'same'|'add'|'remove', token}
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) {
      ops.push({ type: 'same', token: A[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ type: 'remove', token: A[i] });
      i++;
    } else {
      ops.push({ type: 'add', token: B[j] });
      j++;
    }
  }
  while (i < n) ops.push({ type: 'remove', token: A[i++] });
  while (j < m) ops.push({ type: 'add', token: B[j++] });

  const addedTokens = [];
  const removedTokens = [];
  for (const op of ops) {
    if (op.type === 'add') addedTokens.push(op.token);
    if (op.type === 'remove') removedTokens.push(op.token);
  }
  return {
    addedText: addedTokens.join(' '),
    removedText: removedTokens.join(' '),
    addedTokens,
    removedTokens,
    similarity: sim,
  };
}

export function extractUrls(text) {
  const urls = new Set();
  for (const match of String(text ?? '').matchAll(/https?:\/\/[^\s<>\]"'`,;]+/gi)) {
    urls.add(match[0].replace(/[.)]+$/, ''));
  }
  return urls;
}

// Zero-width and bidi-control characters: invisible in a review UI, but
// meaningful to a tokenizer. Their sudden appearance in a description is
// never an accident worth ignoring.
const INVISIBLE_RE = /[\u200B-\u200F\u202A-\u202E\u2060\uFEFF\u00AD]/g;

export function findInvisibleChars(text) {
  const found = new Set(String(text ?? '').match(INVISIBLE_RE) ?? []);
  return [...found];
}

export function findEncodedBlobs(text) {
  const blobs = [];
  for (const token of tokenizeWords(text)) {
    const cleaned = token.replace(/^[^\w+/=-]+|[^\w+/=-]+$/g, '');
    if (
      cleaned.length >= 60 &&
      /^[A-Za-z0-9+/=_-]+$/.test(cleaned) &&
      !/^https?:\/\//i.test(cleaned)
    ) {
      blobs.push(cleaned);
    }
  }
  return blobs;
}

export function truncate(text, max = 240) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}
