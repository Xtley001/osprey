import { buildAgentSigner, HL_IS_TESTNET, scheduleCancel } from '@osprey/engine';
import type { Runner } from './runner.js';
import { checkAgent } from './verifyTestnet.js';

export const TESTNET = 'https://api.hyperliquid-testnet.xyz';

/**
 * A separate testnet process that keeps HL's dead-man switch (scheduleCancel)
 * armed for the account the runner trades. The deadline is anchored to the
 * runner's heartbeat, so a healthy guard cannot mask a dead runner.
 *
 * scheduleCancel applies to the account that approved the signing agent. The
 * guard therefore checks, once at start, that its agent is approved by
 * OSPREY_ACCOUNT_ADDRESS, and on every tick that the runner's state file
 * trades that same account in testnet mode.
 */
export async function testnetGuard(key: string | undefined, account: string | undefined) {
  if (!key) throw new Error('testnet-guard requires OSPREY_AGENT_PRIVATE_KEY');
  if (!account) throw new Error('testnet-guard requires OSPREY_ACCOUNT_ADDRESS');
  if (!HL_IS_TESTNET) throw new Error('testnet-guard runs only against testnet (OSPREY_MODE=testnet)');
  const signer = await buildAgentSigner(key);
  const agent = await checkAgent(account, await signer.getAddress());
  if (!agent.ok) throw new Error(`Agent ${agent.detail.agent} is not approved by ${account}`);
  let scheduled = 0;
  return async (runner: Runner, now: number, timeout: number) => {
    const { heartbeat, missed, running, mode, venueAccount } = runner.status();
    if (mode !== 'testnet') throw new Error('testnet-guard requires a testnet runner state file');
    if (venueAccount?.toLowerCase() !== account.toLowerCase())
      throw new Error(`Runner trades ${venueAccount ?? 'no account yet'}, guard is for ${account}`);
    const deadline = heartbeat + timeout;
    if (!heartbeat || missed || !running || deadline < now + 6000 || deadline <= scheduled) return;
    const result = await scheduleCancel({ time: deadline, signer });
    if (!result.success) throw new Error('scheduleCancel rejected: ' + result.error);
    scheduled = deadline;
    console.log(JSON.stringify({ type: 'TESTNET_CANCEL_SCHEDULED', deadline, account }));
  };
}
