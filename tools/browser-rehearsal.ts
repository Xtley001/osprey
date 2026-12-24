import * as fk from 'candidate-wasm';
import { projectCarry } from '../packages/engine/src/engine/projections';
import { emaFromHistory, updateRateEma } from '../packages/engine/src/engine/harvest';
import type { FundingEvent } from '../packages/engine/src/types/funding';
import { feeLeg, holdInterval, hourlyHistory, HOUR_MS } from '../packages/engine/src/shadow/units';
import { compareField } from '../packages/engine/src/shadow/compare';

declare const WASM_BYTES: string;
const output = document.getElementById('result')!;
let projections = 0, hours = 0, gaps = 0, corrected = 0;
// FundingKit assumes one hour between observations. Once that assumption fails,
// use the existing elapsed-time update from the first irregular sample onward.
function historyCandidate(events: FundingEvent[], span: number) {
  if (!events.length) return undefined;
  const sorted = [...events].sort((a,b) => a.timestamp - b.timestamp);
  const gap = sorted.findIndex((e,i) => i > 0 && e.timestamp - sorted[i-1].timestamp !== HOUR_MS);
  const end = gap < 0 ? sorted.length : gap;
  const seed = fk.ema(hourlyHistory(sorted.slice(0,end).map(e => e.rate)),span);
  try {
    let value = seed.value;
    for (let i=end; i<sorted.length; i++) {
      value = updateRateEma(value, sorted[i].rate, sorted[i].timestamp - sorted[i-1].timestamp, span);
    }
    return value;
  } finally { seed.free(); }
}
function check(ref: unknown, actual: unknown, unit: 'cost'|'rate'|'apr'|'hours') {
  if (!compareField(ref, actual, unit).equal) throw Error(unit + ' mismatch: ' + ref + ' vs ' + actual);
}
try {
  fk.initSync({module: Uint8Array.from(atob(WASM_BYTES), c => c.charCodeAt(0))});
  for (const fees of [
    {perpMaker:0.00015, perpTaker:0.00045, spotMaker:0.0004, spotTaker:0.0007},
    {perpMaker:-0.0001, perpTaker:0.0004, spotMaker:0, spotTaker:0.0005},
    {perpMaker:0, perpTaker:0, spotMaker:0, spotTaker:0},
  ]) for (const makerFraction of [0, 0.25, 0.5, 1]) {
    const cost = fk.roundTripCost([feeLeg(fees.perpMaker,fees.perpTaker),
      feeLeg(fees.spotMaker,fees.spotTaker)], makerFraction);
    for (const ratePerHour of [-0.001, -1e-8, 0, 1e-8, 0.0001, 0.002]) {
      const rate = new fk.Rate(ratePerHour,'1h');
      try {
        for (const holdHours of [0.5, 1, 8, 24, 168, 720]) {
          const ref = projectCarry({fees, makerFraction, ratePerHour, holdHours});
          const gross = fk.annualize(rate,'simple');
          const net = fk.netCarry(rate, holdInterval(holdHours), cost, 1).apr;
          check(ref.cost,cost,'cost');
          check(ref.grossApr,gross,'apr');
          check(ref.netApr,net,'apr');
          check(ref.grossApyOnCapital,gross/2,'apr');
          check(ref.netApyOnCapital,net/2,'apr');
          // The dashboard defines an already recovered fee as zero hours.
          check(ref.breakevenHours,cost <= 0 ? 0 : fk.breakevenHours(rate,cost),'hours');
          projections++;
        }
      } finally { rate.free(); }
    }
  }
  for (const span of [2,6,12,24]) for (const count of [2,8,24,72]) {
    const history = Array.from({length: count}, (_, i) => ({
      symbol:'ETH', timestamp:(i+1)*HOUR_MS, rate:(i%5-2)*0.0001,
    }));
    const ema = fk.ema(hourlyHistory(history.map(e => e.rate)),span);
    try {
      check(emaFromHistory(history,span),historyCandidate([...history].reverse(),span),'rate');
      hours++;
      for (const [start, missing] of [[count-1,2],[count/2,3]]) {
        const irregular = history.map((event,i) => ({
          ...event, timestamp:event.timestamp + (i >= start ? missing*HOUR_MS : 0),
        }));
        const expected = emaFromHistory(irregular,span);
        if (!compareField(expected,ema.value,'rate').equal) gaps++;
        check(expected,historyCandidate([...irregular].reverse(),span),'rate');
        corrected++;
      }
    } finally { ema.free(); }
  }
  if (!gaps) throw Error('Gap fixtures did not exercise elapsed-time weighting');
  output.textContent = 'PASS\n' + projections + ' projections matched\n' + hours +
    ' contiguous histories matched\n' + gaps + ' differences with fixed hourly spacing\n' +
    corrected + ' gapped histories matched with elapsed-time weighting';
} catch (error) {
  output.textContent = 'FAIL after ' + projections + ' projections and ' + hours + ' histories\n' + String(error);
}
