import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Position } from '@osprey/engine';

interface Status {
  mode: 'paper'; running: boolean; armed: boolean; missed: boolean; heartbeat: number; equity: number;
  positions: Position[];
  recentLog: { timestamp: number; type: string; message: string; symbol: string }[];
}
class RunnerAuthError extends Error {}
export default function RunnerDashboard() {
  const [key, setKey] = useState('');
  const [credential, setCredential] = useState('');
  const cache = useQueryClient();
  async function request(path: string, method: 'GET' | 'POST' = 'GET'): Promise<Status> {
    const response = await fetch('/v1/engine/' + path, { method, cache: 'no-store', headers: { 'X-API-Key': credential } });
    if (response.status === 401) {
      throw new RunnerAuthError('Enter the runner API key to connect.');
    }
    if (!response.ok || !response.headers.get('content-type')?.includes('application/json'))
      throw new Error('Runner unavailable. Start osprey run and check the connection.');
    const body = await response.json();
    if (body.mode !== 'paper') throw new Error('Connected server does not expose runner status.');
    return body;
  }
  const queryKey = ['runner-status', credential];
  const status = useQuery({ queryKey, queryFn: () => request('status'), refetchInterval: 5000, retry: false, gcTime: 0 });
  const control = useMutation({
    mutationFn: async (running: boolean) => {
      if (!running && !status.data?.armed) await request('arm', 'POST');
      return request(running ? 'disable' : 'enable', 'POST');
    },
    onSuccess: value => cache.setQueryData(queryKey, value),
  });
  const data = status.data;
  return <section style={{ maxWidth: 900, margin: '0 auto', padding: 24 }}>
    <h1>Harvest runner</h1>
    {status.isPending && <p>Connecting…</p>}
    {status.error && <p role="alert">{status.error.message}</p>}
    {status.error instanceof RunnerAuthError && <form onSubmit={e => { e.preventDefault(); setCredential(key); }}>
      <label>Runner API key <input type="password" value={key} onChange={e => setKey(e.target.value)} /></label>
      <button className="btn">Connect</button>
    </form>}
    {data && <>
      <p>Paper trading · {data.missed ? 'Heartbeat overdue' : data.running ? 'Running' : 'Entries paused'}</p>
      <p>Equity {data.equity.toLocaleString(undefined, { style: 'currency', currency: 'USD' })} · Last cycle {data.heartbeat ? new Date(data.heartbeat).toLocaleString() : 'pending'}</p>
      <button className="btn btn-primary" disabled={control.isPending || !!status.error || data.missed}
        onClick={() => control.mutate(data.running)}>{data.running ? 'Pause entries' : 'Resume entries'}</button>
      {control.error && <p role="alert">{control.error.message}</p>}
      <h2>Paper positions</h2>
      {data.positions.length ? <table><thead><tr><th>Symbol</th><th>Hedge quantity</th><th>Funding earned</th><th>Status</th></tr></thead>
        <tbody>{data.positions.map(p => <tr key={p.id}><td>{p.symbol}</td><td>{p.coinQty}</td><td>{p.fundingEarned.toFixed(4)} USDC</td><td>{p.status}</td></tr>)}</tbody></table>
        : <p>No open positions.</p>}
      <h2>Recent events</h2>
      {data.recentLog.length ? <ul>{data.recentLog.map((e, i) =>
        <li key={e.timestamp + '-' + i}>{new Date(e.timestamp).toLocaleTimeString()} · {e.type} {e.symbol} · {e.message}</li>)}</ul> : <p>No events yet.</p>}
    </>}
    <p><Link to="/app/attended">Open attended browser mode</Link></p>
  </section>;
}
