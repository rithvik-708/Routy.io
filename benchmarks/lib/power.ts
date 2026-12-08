import { signTestP } from "./report-v2.js";

/**
 * Exact power of the report's paired comparison (issue #13): treatment vs baseline over N paired
 * sessions (same task and run), tested with the exact two-sided sign test on discordant pairs.
 *
 * Model: each pair is discordant (exactly one of the two passes) with probability `discordance`;
 * given that, the treatment is the one that passed with probability `winShare`. Power is
 * P(p <= alpha) = sum over k discordant pairs of Binom(k; N, discordance) x P(reject | k), where
 * P(reject | k) sums Binom(x; k, winShare) over the win counts x whose sign-test p is <= alpha.
 * It is exact (no normal approximation), and uses the same signTestP as the report.
 */
function binomPmf(k: number, n: number, p: number): number {
  let logC = 0;
  for (let i = 1; i <= k; i++) logC += Math.log(n - k + i) - Math.log(i);
  if (p === 0) return k === 0 ? 1 : 0;
  if (p === 1) return k === n ? 1 : 0;
  return Math.exp(logC + k * Math.log(p) + (n - k) * Math.log(1 - p));
}

export function signTestPower(pairs: number, discordance: number, winShare: number, alpha = 0.05): number {
  let power = 0;
  for (let k = 0; k <= pairs; k++) {
    const pk = binomPmf(k, pairs, discordance);
    if (pk === 0) continue;
    let reject = 0;
    for (let x = 0; x <= k; x++) {
      const p = signTestP(x, k - x);
      if (p !== null && p <= alpha) reject += binomPmf(x, k, winShare);
    }
    power += pk * reject;
  }
  return power;
}

/** Fewest discordant pairs, all won by one side, that can reach p <= alpha. */
export function minDiscordantForSignificance(alpha = 0.05): number {
  for (let k = 1; k < 100; k++) {
    const p = signTestP(k, 0);
    if (p !== null && p <= alpha) return k;
  }
  return Infinity;
}

/** Smallest number of pairs with power >= target, or null within maxPairs. */
export function pairsForPower(discordance: number, winShare: number, target = 0.8, alpha = 0.05, maxPairs = 400): number | null {
  for (let n = 1; n <= maxPairs; n++) if (signTestPower(n, discordance, winShare, alpha) >= target) return n;
  return null;
}
