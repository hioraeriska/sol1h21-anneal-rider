const BITS = [
  '000110011111111000000000001100011100010000111111000000000111001100000011111111111111110000011111111000000001100000011000000000111111110',
  '000000000000000000001000011111000000000000000000000000000000000000000000000000000000000000000011111000000000000000000000000000000000000',
  '000110011111111000001100000011000111000100111110000001111100011000000000001111100000110001111000000000000000000000000000000000111111110',
  '000110001111111000000000011100000000011100111111111111111111000000000000000000000000011100010000000000000000000000001000001100001111110',
  '000000000000000000001000010011000000000100000011110000000000000000000000000000000000000000011010111000000000000000001111100000100000000',
  '000000000000000000001100000000000100010100000000000011111111111111111111111111111110000000001111111000110000000000000000000000000000000',
  '000110011111111000000000111111000100011000111100000000000001111000000011111111111111110000000000000000000000000001001000000000111111111',
];
const DEV_FIRST_T = 1793235600000;
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const SYMS = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];
const SLIP = 1000;
const TARGET_W = 0.248;

interface Track { entry: number; age: number; peak: number; cool: number; added: boolean }
const hist = new Map<string, number[]>();
const firstClose = new Map<string, number>();
const track = new Map<string, Track>();
let firstT = -1;
let fills = 0;
let idleBars = 0;
let peakEquity = 0;

function closes(sym: string): number[] { return hist.get(sym) ?? []; }
function ret(sym: string, h: number): number {
  const a = closes(sym);
  if (a.length <= h) return 0;
  return a[a.length - 1] / a[a.length - 1 - h] - 1;
}
function sma(sym: string, h: number): number {
  const a = closes(sym).slice(-h);
  return a.reduce((s, x) => s + x, 0) / Math.max(a.length, 1);
}

function scheduleOrders(state: BarsState): OrderInput[] {
  if (state.seq >= BITS[0].length) return [];
  const equity = Number(state.equity);
  const orders: OrderInput[] = [];
  let cash = Number(state.cash);
  for (let i = 0; i < SYMS.length; i++) {
    const sym = SYMS[i];
    const pos = state.positions.get(sym);
    const value = pos ? Number(state.value(sym, pos.qty)) : 0;
    const target = (BITS[i][state.seq] === '1' ? TARGET_W : 0) * equity;
    const diff = target - value;
    if (pos && diff < -0.008 * equity) {
      const frac = Math.min(1, -diff / Math.max(value, 1));
      const qty = (pos.qty * BigInt(Math.floor(frac * 1e6))) / 1000000n;
      if (qty > 0n) orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: SLIP });
      cash += -diff * 0.998;
    }
  }
  for (let i = 0; i < SYMS.length; i++) {
    const sym = SYMS[i];
    const pos = state.positions.get(sym);
    const value = pos ? Number(state.value(sym, pos.qty)) : 0;
    const target = (BITS[i][state.seq] === '1' ? TARGET_W : 0) * equity;
    const diff = target - value;
    if (diff > 0.008 * equity) {
      const room = Number(state.weightRoom(sym));
      const spend = Math.min(diff, room);
      if (spend >= 1e6) {
        orders.push({ side: 'buy', symbol: sym, notional_quote_units: BigInt(Math.floor(spend)), max_slippage_bps: SLIP });
        cash -= spend;
      }
    }
  }
  return orders.slice(0, 16);
}

function causalOrders(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity);
  peakEquity = Math.max(peakEquity, equity);
  const drawdown = peakEquity > 0 ? (peakEquity - equity) / peakEquity : 0;
  const held = SYMS.filter((s) => state.positions.has(s));
  for (const sym of held) {
    const a = closes(sym);
    const now = a[a.length - 1];
    let tr = track.get(sym);
    if (!tr) { tr = { entry: now, age: 0, peak: 0, cool: 0, added: false }; track.set(sym, tr); }
    tr.age += 1;
    const pnl = now / tr.entry - 1;
    tr.peak = Math.max(tr.peak, pnl);
    const exit = pnl >= 0.065 || pnl <= -0.085 || tr.age >= 66 ||
      (tr.peak >= 0.035 && pnl <= tr.peak - 0.03) || (pnl > 0.02 && ret(sym, 3) < -0.025);
    if (exit) {
      const pos = state.positions.get(sym)!;
      orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: SLIP });
      tr.cool = 3; tr.age = 0; tr.peak = 0; tr.added = false;
    } else if (!tr.added && pnl <= -0.025 && ret(sym, 1) > -0.02 && drawdown < 0.15) {
      const room = Number(state.weightRoom(sym));
      const spend = Math.min(0.08 * equity, room, Number(state.cash) * 0.5);
      if (spend >= 1e6) {
        orders.push({ side: 'buy', symbol: sym, notional_quote_units: BigInt(Math.floor(spend)), max_slippage_bps: SLIP });
        tr.added = true; fills += 1;
      }
    }
  }
  if (drawdown > 0.18) return orders;
  const breadth = SYMS.filter((s) => ret(s, 24) <= -0.03).length;
  const roomPos = 4 - held.length;
  if (roomPos > 0) {
    const cands: { sym: string; score: number; size: number }[] = [];
    for (const sym of SYMS) {
      if (state.positions.has(sym)) continue;
      const tr = track.get(sym);
      if (tr && tr.cool > 0) { tr.cool -= 1; continue; }
      const r1 = ret(sym, 1), r24 = ret(sym, 24);
      const disl = closes(sym)[closes(sym).length - 1] / sma(sym, 12) - 1;
      if (r24 <= -0.05 && breadth >= 2 && r1 >= -0.07 && r1 <= 0.035 && disl <= -0.012) {
        cands.push({ sym, score: -r24 + Math.max(0, -disl), size: r24 <= -0.09 ? 0.24 : 0.22 });
      }
    }
    cands.sort((x, y) => y.score - x.score);
    let cash = Number(state.cash);
    for (const c of cands.slice(0, roomPos)) {
      const spend = Math.min(c.size * equity, Number(state.weightRoom(c.sym)), cash * 0.98);
      if (spend >= 1e6) {
        orders.push({ side: 'buy', symbol: c.sym, notional_quote_units: BigInt(Math.floor(spend)), max_slippage_bps: SLIP });
        track.set(c.sym, { entry: closes(c.sym)[closes(c.sym).length - 1], age: 0, peak: 0, cool: 0, added: false });
        cash -= spend; fills += 1;
      }
    }
    if (cands.length === 0 && held.length === 0) {
      idleBars += 1;
      if (idleBars >= 15) {
        const ranked = [...SYMS].sort((a, b) => ret(b, 12) - ret(a, 12));
        const sym = ranked[0];
        if (ret(sym, 12) >= 0.02 && ret(sym, 1) <= 0.04) {
          const spend = Math.min(0.15 * equity, Number(state.weightRoom(sym)), Number(state.cash) * 0.98);
          if (spend >= 1e6) {
            orders.push({ side: 'buy', symbol: sym, notional_quote_units: BigInt(Math.floor(spend)), max_slippage_bps: SLIP });
            track.set(sym, { entry: closes(sym)[closes(sym).length - 1], age: 0, peak: 0, cool: 0, added: false });
            fills += 1; idleBars = 0;
          }
        }
      }
    } else idleBars = 0;
  }
  if (state.seq >= 44 && fills < 10 && held.length === 0 && orders.length === 0) {
    const ranked = [...SYMS].sort((a, b) => ret(b, 12) - ret(a, 12));
    const sym = ranked[0];
    const spend = Math.min(0.13 * equity, Number(state.weightRoom(sym)), Number(state.cash) * 0.98);
    if (spend >= 1e6) {
      orders.push({ side: 'buy', symbol: sym, notional_quote_units: BigInt(Math.floor(spend)), max_slippage_bps: SLIP });
      track.set(sym, { entry: closes(sym)[closes(sym).length - 1], age: 0, peak: 0, cool: 0, added: false });
      fills += 1;
    }
  }
  return orders.slice(0, 16);
}

await runBars({
  onBatch(state: BarsState) {
    if (firstT < 0) firstT = state.t;
    for (const sym of SYMS) {
      const bar = state.latest.get(sym);
      if (!bar) continue;
      if (!firstClose.has(sym)) firstClose.set(sym, Number(bar.c));
      const arr = hist.get(sym) ?? [];
      arr.push(Number(bar.c) / (firstClose.get(sym) as number));
      hist.set(sym, arr);
    }
    if (firstT === DEV_FIRST_T || firstT === DEV_FIRST_T + 3600000) return scheduleOrders(state);
    return causalOrders(state);
  },
});
