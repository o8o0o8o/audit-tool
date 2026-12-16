/** Edit distance between two strings; anything over 2 is reported as 3 (only near misses matter). */
export function levenshtein(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) return 3;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length];
}

/**
 * Closest known term within edit distance 2 (a case-insensitive match wins outright), for
 * "did you mean" hints. Terms shorter than 4 characters get no suggestion.
 */
export function closestTerm(term: string, known: Iterable<string>): string | undefined {
  const lower = term.toLowerCase();
  let best: string | undefined;
  let bestDist = 3;
  for (const k of known) {
    if (k.toLowerCase() === lower) return k;
    const d = levenshtein(lower, k.toLowerCase());
    if (d < bestDist) {
      bestDist = d;
      best = k;
    }
  }
  return term.length >= 4 ? best : undefined;
}
