/**
 * The runner dashboard's controls. The runner below enforces the same rules
 * as packages/server's Runner.control (enable needs an armed runner and a
 * fresh heartbeat); it serves controls only and places no orders.
 *
 * Known bug (M4 review): one click on "Resume entries" armed AND enabled the
 * runner. Arming and enabling must be two separate, deliberate steps. The
 * dashboard also refused any runner not in paper mode.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import RunnerDashboard from './RunnerDashboard';

function fakeRunner(mode: 'paper' | 'testnet' | 'live', extra: Record<string, unknown> = {}) {
  const state = { mode, armed: false, running: false, missed: false, heartbeat: Date.now(), equity: 1000,
    positions: [], recentLog: [], ...extra } as Record<string, unknown>;
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const action = String(url).replace('/v1/engine/', '');
    if (init?.method === 'POST') {
      calls.push(action);
      if (action === 'arm') state.armed = true;
      else if (action === 'enable') {
        if (!state.armed || state.missed) return new Response(JSON.stringify({ error: 'control_conflict' }), { status: 409, headers: { 'content-type': 'application/json' } });
        state.running = true;
      } else if (action === 'disable') state.running = false;
      else if (action === 'acknowledge') state.blocked = undefined;
    }
    return new Response(JSON.stringify(state), { headers: { 'content-type': 'application/json' } });
  });
  return { state, calls };
}

function show() {
  render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><RunnerDashboard /></MemoryRouter></QueryClientProvider>);
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('runner dashboard controls', () => {
  it.fails('arming and enabling are two separate steps', async () => {
    const { calls } = fakeRunner('paper');
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Arm' }));
    await waitFor(() => expect(calls).toEqual(['arm']));
    expect(await screen.findByText(/Armed/)).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Enable entries' }));
    await waitFor(() => expect(calls).toEqual(['arm', 'enable']));
    expect(await screen.findByText(/Running/)).toBeInTheDocument();
  });

  it.fails('shows a testnet or live runner instead of refusing it, and offers acknowledge when blocked', async () => {
    const { calls } = fakeRunner('live', { blocked: { reason: 'Unexplained balance difference', at: 1 } });
    show();
    expect(await screen.findByText(/LIVE/)).toBeInTheDocument();
    expect(await screen.findByText(/Unexplained balance difference/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Acknowledge' }));
    await waitFor(() => expect(calls).toEqual(['acknowledge']));
  });
});
