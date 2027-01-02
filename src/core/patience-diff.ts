import { type LineOrigin, splitLines } from "./blame";

function longestIncreasingSubsequence(
  pairs: ReadonlyArray<[number, number]>
): Array<[number, number]> {
  const n = pairs.length;
  if (n === 0) return [];
  const tails: number[] = [];
  const prev = new Int32Array(n);
  prev.fill(-1);

  for (let i = 0; i < n; i++) {
    const val = pairs[i][1];
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pairs[tails[mid]][1] < val) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[i] = tails[lo - 1];
    tails[lo] = i;
  }

  const out: Array<[number, number]> = [];
  let k = tails[tails.length - 1];
  while (k >= 0) {
    out.push(pairs[k]);
    k = prev[k];
  }
  out.reverse();
  return out;
}

function lcsFallback(
  a: readonly string[],
  a0: number,
  a1: number,
  b: readonly string[],
  b0: number,
  b1: number,
  out: Array<[number, number]>
): void {
  const m = a1 - a0;
  const n = b1 - b0;
  if (m <= 0 || n <= 0) return;
  if (m * n > 2_000_000) {
    // 1. Guard pathological huge blocks without unique anchors from O(m*n) memory blowup.
    const lim = Math.min(m, n);
    for (let i = 0; i < lim; i++) {
      if (a[a0 + i] === b[b0 + i]) out.push([a0 + i, b0 + i]);
    }
    return;
  }
  const width = n + 1;
  const dp = new Int32Array((m + 1) * width);
  for (let i = m - 1; i >= 0; i--) {
    const ai = a[a0 + i];
    const row = i * width;
    const nextRow = (i + 1) * width;
    for (let j = n - 1; j >= 0; j--) {
      if (ai === b[b0 + j]) {
        dp[row + j] = dp[nextRow + j + 1] + 1;
      } else {
        const down = dp[nextRow + j];
        const right = dp[row + j + 1];
        dp[row + j] = down >= right ? down : right;
      }
    }
  }
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[a0 + i] === b[b0 + j]) {
      out.push([a0 + i, b0 + j]);
      i++;
      j++;
    } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
      i++;
    } else {
      j++;
    }
  }
}

function matchRange(
  a: readonly string[],
  a0: number,
  a1: number,
  b: readonly string[],
  b0: number,
  b1: number,
  out: Array<[number, number]>
): void {
  let loA = a0;
  let hiA = a1;
  let loB = b0;
  let hiB = b1;

  while (loA < hiA && loB < hiB && a[loA] === b[loB]) {
    out.push([loA, loB]);
    loA++;
    loB++;
  }
  const suffix: Array<[number, number]> = [];
  while (loA < hiA && loB < hiB && a[hiA - 1] === b[hiB - 1]) {
    hiA--;
    hiB--;
    suffix.push([hiA, hiB]);
  }

  if (loA < hiA && loB < hiB) {
    const countsA = new Map<string, number>();
    const posA = new Map<string, number>();
    for (let i = loA; i < hiA; i++) {
      const line = a[i];
      const c = (countsA.get(line) ?? 0) + 1;
      countsA.set(line, c);
      if (c === 1) posA.set(line, i);
    }

    const countsB = new Map<string, number>();
    const posB = new Map<string, number>();
    for (let j = loB; j < hiB; j++) {
      const line = b[j];
      const c = (countsB.get(line) ?? 0) + 1;
      countsB.set(line, c);
      if (c === 1) posB.set(line, j);
    }

    const candidates: Array<[number, number]> = [];
    for (let i = loA; i < hiA; i++) {
      const line = a[i];
      if (countsA.get(line) === 1 && countsB.get(line) === 1) {
        const ai = posA.get(line)!;
        const bi = posB.get(line)!;
        candidates.push([ai, bi]);
      }
    }

    const anchors = longestIncreasingSubsequence(candidates);
    if (anchors.length === 0) {
      lcsFallback(a, loA, hiA, b, loB, hiB, out);
    } else {
      let curA = loA;
      let curB = loB;
      for (const [ai, bi] of anchors) {
        matchRange(a, curA, ai, b, curB, bi, out);
        out.push([ai, bi]);
        curA = ai + 1;
        curB = bi + 1;
      }
      matchRange(a, curA, hiA, b, curB, hiB, out);
    }
  }

  for (let k = suffix.length - 1; k >= 0; k--) {
    out.push(suffix[k]);
  }
}

export function patienceMatch(
  a: readonly string[],
  b: readonly string[]
): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  matchRange(a, 0, a.length, b, 0, b.length, out);
  return out;
}

export function diffBlame(
  baseText: string,
  baseOrigins: readonly LineOrigin[],
  nextText: string,
  currentOrigin: LineOrigin
): LineOrigin[] {
  const baseLines = splitLines(baseText);
  const nextLines = splitLines(nextText);
  if (baseOrigins.length !== baseLines.length) {
    return nextLines.map(() => currentOrigin);
  }
  const result = new Array<LineOrigin>(nextLines.length);
  result.fill(currentOrigin);
  const matches = patienceMatch(baseLines, nextLines);
  for (const [ai, bi] of matches) {
    result[bi] = baseOrigins[ai];
  }
  return result;
}
