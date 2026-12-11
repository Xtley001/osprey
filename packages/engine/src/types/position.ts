export interface Position {
  id: string;
  symbol: string;
  entryTime: number;
  entryPrice: number;
  entryRate: number;
  notional: number;       // USDC (each leg — perp notional = capital/2)
  fundingEarned: number;  // USDC cumulative (from HL API cumFunding.sinceOpen for live positions)
  feesPaid: number;
  currentPrice: number;
  currentRate: number;
  hedgeDrift: number;     // %
  hoursHeld: number;
  /** Hedge quantity in coins (spot to sell on exit). Absent on positions opened before M2. */
  coinQty?: number;
  /**
   * 'UNHEDGED': an entry or exit left one leg open. The engine retries a full
   * exit every cycle until the venue is flat for this symbol.
   */
  status?: 'OPEN' | 'UNHEDGED';
  /** Average fill price of the spot hedge. Absent: assumed equal to entryPrice. */
  spotEntryPrice?: number;
  /** Latest spot hedge price. Absent: assumed equal to currentPrice (perp mark). */
  spotPrice?: number;
}

export interface Trade {
  id: string;
  symbol: string;
  entryTime: number;
  exitTime: number;
  hoursHeld: number;
  avgRate: number;
  grossFunding: number;
  fees: number;
  net: number;
}

export interface PnLSummary {
  totalFundingEarned: number;
  totalFeesPaid: number;
  netProfit: number;
  bestPair: string;
  numTrades: number;
}
