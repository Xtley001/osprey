import { buildAgentSigner } from '@osprey/engine';
import { HttpTransport } from '@nktkas/hyperliquid';
import { scheduleCancel } from '@nktkas/hyperliquid/api/exchange';
import type { Runner } from './runner.js';

export const TESTNET = 'https://api.hyperliquid-testnet.xyz';

// A separate opt-in testnet process owns the agent key. Its deadline is
// anchored to the worker heartbeat, so a healthy guard cannot mask a dead worker.
export async function testnetGuard(key: string | undefined) {
  if (!key) throw new Error('testnet-guard requires OSPREY_AGENT_PRIVATE_KEY');
  const wallet = await buildAgentSigner(key);
  const transport = new HttpTransport({ isTestnet: true, apiUrl: TESTNET });
  let scheduled = 0;
  return async (runner: Runner, now: number, timeout: number) => {
    const { heartbeat, missed, running, source } = runner.status();
    if (source !== TESTNET) throw new Error('testnet-guard requires a testnet market-data runner');
    const deadline = heartbeat + timeout;
    if (!heartbeat || missed || !running || deadline < now + 6000 || deadline <= scheduled) return;
    await scheduleCancel({ transport, wallet }, { time: deadline });
    scheduled = deadline;
    console.log(JSON.stringify({ type: 'TESTNET_CANCEL_SCHEDULED', deadline }));
  };
}
