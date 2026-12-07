/**
 * Hyperliquid cumFunding sign — the ONE place it is interpreted.
 *
 * clearinghouseState reports `cumFunding.{allTime,sinceOpen,sinceChange}` per
 * position. Third-party docs describe positive values as funding PAID by the
 * account. Osprey previously stored sinceOpen directly as funding EARNED, which
 * is sign-flipped if that is right (P0-11).
 *
 * VERIFY ON TESTNET before live trading: open a small short on a coin with
 * positive funding, wait one funding hour, and check the sign of sinceOpen
 * (expected: negative, because a short RECEIVES positive funding). Then change
 * this constant if needed; the fake venue's `cumFundingPositiveMeans` must match.
 */
export const HL_CUM_FUNDING_POSITIVE_MEANS: 'paid' | 'received' = 'paid';

/** Funding earned (positive = received) from a raw HL cumFunding value. */
export function fundingEarnedFromCumFunding(
  raw: string | number | null | undefined,
  positiveMeans: 'paid' | 'received' = HL_CUM_FUNDING_POSITIVE_MEANS,
): number {
  const v = typeof raw === 'number' ? raw : parseFloat(raw ?? '');
  if (!Number.isFinite(v)) return NaN;
  return positiveMeans === 'paid' ? -v : v;
}
