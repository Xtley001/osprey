/**
 * Daily shadow diff report: counts per decision and category, worst cases,
 * examples, every formula difference with its verdict, and the clean-day
 * verdict (docs/SHADOW.md).
 */
import { CATEGORIES, classify, EXPLANATIONS, isExplained, type Category } from './explain';
import { DECISIONS, type Decision, type ShadowLine, type ShadowRecord } from './record';

/** Expected strategy cycles per UTC day at the 30 s poll interval. */
export const CYCLES_PER_DAY = 2880;
/** A clean day needs this share of the expected cycles (restarts and outages happen). */
export const MIN_COVERAGE = 0.9;

export interface DecisionStats {
  compared: number;
  matched: number;
  byCategory: Record<Category, number>;
  /** Largest relative difference among mismatches, with the record. */
  worst?: { rel: number; field: string; record: ShadowRecord };
  examples: Partial<Record<Category, ShadowRecord>>;
}

export interface ShadowReport {
  kind: 'osprey-shadow-report';
  version: 1;
  days: string[];
  cycles: number;
  expectedCycles: number;
  coverage: number;
  decisions: Record<Decision, DecisionStats>;
  totals: Record<Category | 'compared' | 'matched', number>;
  /** Registered explanations that matched at least one record. */
  verdicts: Array<{ id: string; category: Category; title: string; verdict: unknown; count: number }>;
  unexplained: ShadowRecord[];
  clean: boolean;
  reasons: string[];
}

function emptyCats(): Record<Category, number> {
  return Object.fromEntries(CATEGORIES.map(c => [c, 0])) as Record<Category, number>;
}

/**
 * Build the report. `days` are the UTC days the lines cover (for coverage);
 * pass [] for a scenario check, which has no expected cycle count.
 */
export function buildReport(lines: ShadowLine[], days: string[]): ShadowReport {
  const decisions = Object.fromEntries(DECISIONS.map(d => [d, { compared: 0, matched: 0, byCategory: emptyCats(), examples: {} }])) as
    Record<Decision, DecisionStats>;
  const verdictCounts = new Map<string, number>();
  const unexplained: ShadowRecord[] = [];
  let cycles = 0;
  for (const line of lines) {
    if (line.decision === 'cycle.summary') {
      cycles++;
      for (const [d, c] of Object.entries(line.counts)) {
        const s = decisions[d as Decision];
        if (!s || !c) continue;
        s.compared += c.compared;
        s.matched += c.matched;
      }
      continue;
    }
    const r = line;
    if (r.match) continue;
    const s = decisions[r.decision];
    const c = classify(r);
    if (c.category === 'match') continue;
    s.byCategory[c.category]++;
    s.examples[c.category] ??= r;
    if (c.explanation) verdictCounts.set(c.explanation.id, (verdictCounts.get(c.explanation.id) ?? 0) + 1);
    if (!isExplained(c.category)) {
      if (unexplained.length < 200) unexplained.push(r);
    }
    for (const f of c.fields) {
      const rel = r.diff[f].rel ?? (r.diff[f].class === 'exact' ? Infinity : 0);
      if (!s.worst || rel > s.worst.rel) s.worst = { rel, field: f, record: r };
    }
  }
  const totals = { ...emptyCats(), compared: 0, matched: 0 };
  for (const s of Object.values(decisions)) {
    totals.compared += s.compared;
    totals.matched += s.matched;
    for (const cat of CATEGORIES) totals[cat] += s.byCategory[cat];
  }
  const expectedCycles = days.length * CYCLES_PER_DAY;
  const coverage = expectedCycles ? cycles / expectedCycles : 1;
  const reasons: string[] = [];
  if (totals.UNEXPLAINED) reasons.push(`${totals.UNEXPLAINED} UNEXPLAINED differences`);
  if (totals['unit/interval']) reasons.push(`${totals['unit/interval']} unit/interval differences without a verdict`);
  if (expectedCycles && coverage < MIN_COVERAGE) reasons.push(`coverage ${(coverage * 100).toFixed(1)}% < ${MIN_COVERAGE * 100}% of expected cycles`);
  if (!cycles) reasons.push('no cycles recorded');
  const verdicts = EXPLANATIONS.filter(e => verdictCounts.has(e.id)).map(e => ({ id: e.id, category: e.category, title: e.title,
    verdict: e.verdict, count: verdictCounts.get(e.id)! }));
  return { kind: 'osprey-shadow-report', version: 1, days, cycles, expectedCycles, coverage, decisions, totals, verdicts,
    unexplained, clean: reasons.length === 0, reasons };
}

const pad = (s: string | number, n: number) => String(s).padEnd(n);
const lpad = (s: string | number, n: number) => String(s).padStart(n);

function brief(r: ShadowRecord) {
  const diffs = Object.entries(r.diff).filter(([, d]) => !d.equal)
    .map(([f]) => `${f}: old ${JSON.stringify(r.old[f])} new ${JSON.stringify(r.new[f])}`).join('; ');
  return `${new Date(r.timestamp).toISOString()} ${r.decision}${r.subject ? ' ' + r.subject : ''} — ${diffs}` +
    (r.error ? ` — fundingkit error: ${r.error}` : '') + `\n      inputs ${JSON.stringify(r.inputs)}`;
}

function verdictText(v: unknown) {
  const x = v as { kind: string; planItem?: string; test?: string; forSessionA?: string; convention?: string; why?: string };
  if (x.kind === 'old engine wrong') return `old engine wrong → PLAN.md ${x.planItem}; it.fails test ${x.test}`;
  if (x.kind === 'fundingkit wrong') return `fundingkit wrong → for Session A: ${x.forSessionA}`;
  if (x.kind === 'convention') return `both defensible (convention): ${x.convention}`;
  return `data source/timing: ${x.why}`;
}

/** Markdown report. */
export function formatReport(r: ShadowReport): string {
  const out: string[] = [];
  out.push(`# Osprey shadow report — ${r.days.length ? r.days.join(', ') : 'recorded scenarios'}`, '');
  out.push(`**Result: ${r.clean ? 'CLEAN' : 'NOT CLEAN'}**${r.reasons.length ? ' — ' + r.reasons.join('; ') : ''}`, '');
  out.push(`Cycles ${r.cycles}${r.expectedCycles ? ` of ${r.expectedCycles} expected (coverage ${(r.coverage * 100).toFixed(1)}%)` : ''}. ` +
    `Comparisons ${r.totals.compared}, matched ${r.totals.matched}.`, '');
  out.push('## Per decision', '', '```text',
    `${pad('decision', 18)} ${lpad('compared', 9)} ${lpad('matched', 9)} ${CATEGORIES.map(c => lpad(c, c.length + 1)).join('')}`);
  for (const [d, s] of Object.entries(r.decisions)) {
    if (!s.compared && !Object.values(s.byCategory).some(Boolean)) continue;
    out.push(`${pad(d, 18)} ${lpad(s.compared, 9)} ${lpad(s.matched, 9)} ${CATEGORIES.map(c => lpad(s.byCategory[c], c.length + 1)).join('')}`);
  }
  out.push('```', '');
  out.push('## Formula and data differences, with verdicts', '');
  if (!r.verdicts.length) out.push('None.', '');
  for (const v of r.verdicts) out.push(`- **${v.id}** (${v.category}, ${v.count} records): ${v.title}.  `, `  Verdict: ${verdictText(v.verdict)}`);
  out.push('', '## Worst case and an example per decision', '');
  for (const [d, s] of Object.entries(r.decisions)) {
    if (!s.worst) continue;
    out.push(`- ${d}: worst ${s.worst.field} rel ${Number.isFinite(s.worst.rel) ? s.worst.rel.toExponential(2) : 'exact field'}`,
      `    ${brief(s.worst.record)}`);
  }
  out.push('', `## UNEXPLAINED and unit/interval (${r.totals.UNEXPLAINED + r.totals['unit/interval']})`, '');
  if (!r.unexplained.length) out.push('None.');
  for (const u of r.unexplained.slice(0, 20)) out.push(`- ${brief(u)}`);
  out.push('');
  return out.join('\n');
}
