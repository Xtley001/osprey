/**
 * Shadow mode (PLAN L8): every engine decision is computed twice, with
 * Osprey's math (live, always the one used) and with fundingkit, and each
 * pair is recorded. Server-only: the engine entry point does not export this.
 *
 *   const shadow = Shadow.fromEnv(process.env, stateDir, mode);  // undefined when off
 *   shadow?.observe(input);                                       // never throws
 */
import { join } from 'node:path';
import { loadFundingkit, type FkApi, type LoadOptions } from './fundingkit';
import { shadowCycle, type ShadowCycleInput } from './decisions';
import { JsonlSink, MemorySink, type ShadowLine, type ShadowSink } from './record';

export * from './compare';
export * from './record';
export * from './units';
export * from './explain';
export * from './report';
export { shadowCycle, type ShadowCycleInput, type ShadowFees, type ShadowPerp } from './decisions';
export { loadFundingkit, resetFundingkitLoader, FUNDINGKIT_WASM_DIR, type FkApi } from './fundingkit';

const WARN_EVERY_MS = 3_600_000;

export class Shadow {
  private lastWarn = -Infinity;
  /** Cycles observed, and cycles whose shadow computation or write failed. */
  readonly stats = { cycles: 0, failures: 0 };

  constructor(private readonly fk: FkApi, readonly sink: ShadowSink,
    private readonly warn: (message: string) => void = console.warn) {}

  /**
   * Shadow mode from the environment: OSPREY_SHADOW=on turns it on, records go
   * to OSPREY_SHADOW_DIR (default <stateDir>/shadow). Undefined when off or
   * when fundingkit cannot load (after one warning).
   */
  static fromEnv(env: Record<string, string | undefined>, stateDir: string, opts: LoadOptions = {}): Shadow | undefined {
    if (!['on', '1', 'true'].includes((env.OSPREY_SHADOW ?? '').toLowerCase())) return undefined;
    const fk = loadFundingkit(opts);
    if (!fk) return undefined;
    return new Shadow(fk, new JsonlSink(env.OSPREY_SHADOW_DIR ?? join(stateDir, 'shadow')), opts.warn);
  }

  /** In-memory shadow for tests and the recorded-scenario check. */
  static inMemory(opts: LoadOptions = {}): { shadow: Shadow; lines: ShadowLine[] } | undefined {
    const fk = loadFundingkit(opts);
    if (!fk) return undefined;
    const sink = new MemorySink();
    return { shadow: new Shadow(fk, sink, opts.warn), lines: sink.lines };
  }

  /**
   * Record one cycle. The input is copied first, so neither side can change
   * what the live path holds. Never throws; failures warn at most hourly.
   */
  observe(input: ShadowCycleInput): void {
    this.stats.cycles++;
    try {
      this.sink.write(shadowCycle(this.fk, structuredClone(input)));
    } catch (error) {
      this.stats.failures++;
      if (input.now - this.lastWarn >= WARN_EVERY_MS) {
        this.lastWarn = input.now;
        this.warn(`[shadow] cycle not recorded: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
}
