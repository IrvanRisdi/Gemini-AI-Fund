#!/usr/bin/env node
/** Spot-only, multi-timeframe setup scanner. It creates pending-order
 * candidates only; execution and risk checks happen in execute-paper-trades. */
import fs from 'node:fs';
import path from 'node:path';
import { adx, atr, bollingerBands, ema, rsi, type OHLCV } from '../lib/indicators.js';
import { fetchCoinOhlcv } from '../dashboard/lib/coin-market.js';
import { AGGRESSIVE_ORDER_TTL_MINUTES, AGGRESSIVE_REWARD_MULTIPLE, AGGRESSIVE_STRATEGY_VERSION, AGGRESSIVE_TIME_STOP_HOURS, aggressiveAllocationPct, latestIgnition } from './aggressive-momentum.js';
import { discoverTradingUniverse, type UniversePair } from './coin-universe.js';
import { validNetPlan } from './trading-math.js';

type Owner = 'aggressive-breakout-trader';
const COIN_STRATEGY_VERSION = AGGRESSIVE_STRATEGY_VERSION;
type MarketRegime = { riskOn: boolean; close: number | null; ema21: number | null; adx: number | null; btcReturn24h: number; reason: string };
export interface Candidate {
  id: string; pair: string; agent: Owner; side: 'long'; quoteCurrency: 'USDT'; type: 'limit' | 'stop'; timeframe: '5m' | '15m' | '1h' | '4h';
  entryLow: number; entryHigh: number; stopPrice: number; targetPrice: number; expiresAt: string;
  confirmations: string[]; reason: string; score: number; volumeRatio: number; allocationPct: number;
  rewardMultiple: number; validationStatus: 'validated' | 'research';
  strategyVersion: typeof AGGRESSIVE_STRATEGY_VERSION;
  /** Optional exit management carried to the position (default: no time stop, breakeven at +1.25R). */
  timeStopHours?: number; breakevenAtR?: number | null;
}
export interface PairDiagnostic {
  pair: string;
  source: UniversePair['source'];
  selectedBecause: UniversePair['selectedBecause'];
  volumeIdr24h: number;
  status: 'uptrend' | 'downtrend' | 'sideways' | 'insufficient-data';
  close: number | null;
  ema9: number | null;
  ema21: number | null;
  adx: number | null;
  relativeVolume: number | null;
  candidates: number;
}

function choppiness(candles: OHLCV[], period = 14) {
  const bars = candles.slice(-(period + 1)); if (bars.length < period + 1) return 0;
  let trueRangeSum = 0;
  for (let index = 1; index < bars.length; index += 1) {
    const bar = bars[index]!; const previousClose = bars[index - 1]!.close;
    trueRangeSum += Math.max(bar.high - bar.low, Math.abs(bar.high - previousClose), Math.abs(bar.low - previousClose));
  }
  const span = Math.max(...bars.slice(1).map((bar) => bar.high)) - Math.min(...bars.slice(1).map((bar) => bar.low));
  return span > 0 ? 100 * Math.log10(trueRangeSum / span) / Math.log10(period) : 100;
}
function metric(candles: OHLCV[], lookback = 24) {
  const closed = candles.slice(0, -1); if (closed.length < 55) return null;
  const closes = closed.map((c) => c.close); const last = closed.at(-1)!; const prior = closed.slice(-(lookback + 1), -1);
  const bands = bollingerBands(closes, 20, 2); const av = prior.reduce((s, c) => s + c.volume, 0) / prior.length;
  return { last, closes, chop: choppiness(closed), adx: adx(closed, 14).at(-1)!, ema9: ema(closes, 9).at(-1)!, ema21: ema(closes, 21).at(-1)!, rsi: rsi(closes, 14).at(-1)!, previousRsi: rsi(closes.slice(0, -1), 14).at(-1)!, atr: atr(closed, 14).at(-1)!, upper: bands.upper.at(-1)!, lower: bands.lower.at(-1)!, mid: bands.middle.at(-1)!, resistance: Math.max(...prior.map((c) => c.high)), support: Math.min(...prior.map((c) => c.low)), vol: av > 0 ? last.volume / av : 0, closed };
}

async function scanPair(universePair: UniversePair, market: MarketRegime): Promise<{ candidates: Candidate[]; diagnostic: PairDiagnostic }> {
  const pair = universePair.pair;
  const [fifteenMinute, oneHourRaw, fourHour] = await Promise.all([
    fetchCoinOhlcv(pair, '15m', 160),
    fetchCoinOhlcv(pair, '1h', 120),
    fetchCoinOhlcv(pair, '4h', 140),
  ]);
  const one = metric(fifteenMinute, 24);
  const oneHour = metric(oneHourRaw, 24);
  const four = metric(fourHour, 24);
  if (!one || !oneHour || !four) return { candidates: [], diagnostic: { pair, source: universePair.source, selectedBecause: universePair.selectedBecause, volumeIdr24h: universePair.volumeIdr, status: 'insufficient-data', close: null, ema9: null, ema21: null, adx: null, relativeVolume: null, candidates: 0 } };
  const candidates: Candidate[] = [];
  const liquid = one.closed.slice(-20).filter((bar) => bar.volume > 0).length >= 18 && one.atr / one.last.close <= 0.08;
  const id = (owner: Owner) => `${owner}-${pair}-${Date.now()}`;

  const pairReturn24h = four.closed.length >= 7 ? four.last.close / four.closed.at(-7)!.close - 1 : 0;
  const relativeStrengthVsBtc = pairReturn24h - market.btcReturn24h;

  // Aggressive Breakout v6 (sole active Spot agent): 1H High-Velocity Momentum Ignition with RS vs BTC.
  if (liquid && four.ema9 > four.ema21 && four.last.close >= four.ema21) {
    const plan = latestIgnition(oneHour.closed, {
      ema9: four.ema9,
      ema21: four.ema21,
      close: four.last.close,
      pairReturn24h,
      btcReturn24h: market.btcReturn24h,
    });
    if (plan && validNetPlan(plan.entry, plan.stop, plan.target, AGGRESSIVE_REWARD_MULTIPLE)) {
      const allocationPct = aggressiveAllocationPct(plan.relativeVolume);
      candidates.push({
        id: id('aggressive-breakout-trader'), pair, agent: 'aggressive-breakout-trader', side: 'long', quoteCurrency: 'USDT', type: 'stop', timeframe: '1h',
        entryLow: plan.entry, entryHigh: plan.entry, stopPrice: plan.stop, targetPrice: plan.target,
        expiresAt: new Date(Date.now() + AGGRESSIVE_ORDER_TTL_MINUTES * 60_000).toISOString(),
        confirmations: [
          `Relative strength 24j +${(relativeStrengthVsBtc * 100).toFixed(1)}% vs BTC`,
          'Trend 4H EMA9 > EMA21',
          `Close 1H menembus high 24 jam dengan volume ${plan.relativeVolume.toFixed(1)}x`,
          `Stop ${(((plan.entry - plan.stop) / plan.entry) * 100).toFixed(1)}% · breakeven +1,5R · target 3R bersih · time stop ${AGGRESSIVE_TIME_STOP_HOURS} jam`,
        ],
        score: 5, volumeRatio: plan.relativeVolume, allocationPct, rewardMultiple: AGGRESSIVE_REWARD_MULTIPLE,
        validationStatus: 'validated', strategyVersion: AGGRESSIVE_STRATEGY_VERSION, timeStopHours: AGGRESSIVE_TIME_STOP_HOURS, breakevenAtR: 1.5,
        reason: 'Momentum ignition 1H: breakout 24 jam dengan RVOL >=3,5x dan relative strength terhadap BTC.',
      });
    }
  }

  const status: PairDiagnostic['status'] = four.ema9 > four.ema21 && four.last.close >= four.ema9
    ? 'uptrend'
    : four.ema9 < four.ema21 && four.last.close <= four.ema9
      ? 'downtrend'
      : 'sideways';
  return {
    candidates,
    diagnostic: {
      pair,
      source: universePair.source,
      selectedBecause: universePair.selectedBecause,
      volumeIdr24h: universePair.volumeIdr,
      status,
      close: four.last.close,
      ema9: four.ema9,
      ema21: four.ema21,
      adx: four.adx,
      relativeVolume: four.vol,
      candidates: candidates.length,
    },
  };
}

async function mapLimit<T, R>(items: T[], concurrency: number, callback: (item: T) => Promise<R>): Promise<PromiseSettledResult<R>[]> {
  const results = new Array<PromiseSettledResult<R>>(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const index = cursor++;
      try { results[index] = { status: 'fulfilled', value: await callback(items[index]!) }; }
      catch (reason) { results[index] = { status: 'rejected', reason }; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return results;
}

async function readMarketRegime(): Promise<MarketRegime> {
  try {
    const candles = await fetchCoinOhlcv('btcidr', '4h', 140);
    const btc = metric(candles);
    if (!btc) return { riskOn: false, close: null, ema21: null, adx: null, btcReturn24h: 0, reason: 'Data BTC 4H belum cukup' };
    const riskOn = btc.ema9 >= btc.ema21 && btc.last.close >= btc.ema21 && btc.adx >= 18;
    const btcReturn24h = btc.closed.length >= 7 ? btc.last.close / btc.closed.at(-7)!.close - 1 : 0;
    return {
      riskOn,
      close: btc.last.close,
      ema21: btc.ema21,
      adx: btc.adx,
      btcReturn24h,
      reason: riskOn ? 'BTC 4H bullish dan ADX ≥ 18' : 'BTC 4H netral/korektif; strategi selektif tetap berjalan sesuai filter masing-masing',
    };
  } catch (error) {
    return { riskOn: false, close: null, ema21: null, adx: null, btcReturn24h: 0, reason: `Regime BTC gagal dibaca: ${String(error)}` };
  }
}

function activeLedgerPairs(): string[] {
  const ledgerPath = path.join(process.cwd(), '.desk', 'paper-ledger.json');
  try {
    const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) as { agents?: Record<string, { positions?: Record<string, unknown>; pendingOrders?: Array<{ pair?: string; status?: string }> }> };
    const book = ledger.agents?.['aggressive-breakout-trader'];
    if (!book) return [];
    return [...new Set([
      ...Object.keys(book.positions ?? {}),
      ...(book.pendingOrders ?? []).filter((order) => order.status === 'pending').map((order) => order.pair ?? ''),
    ].filter(Boolean))];
  } catch {
    return [];
  }
}

async function main() {
  const [universe, marketRegime] = await Promise.all([discoverTradingUniverse(activeLedgerPairs()), readMarketRegime()]);
  const results = await mapLimit(universe, 6, (pair) => scanPair(pair, marketRegime)); const candidates: Candidate[] = []; const diagnostics: PairDiagnostic[] = []; const errors: string[] = [];
  results.forEach((result, index) => {
    if (result.status === 'fulfilled') { candidates.push(...result.value.candidates); diagnostics.push(result.value.diagnostic); }
    else errors.push(`${universe[index]?.pair ?? 'unknown'}: ${String(result.reason)}`);
  });
  const output = { timestamp: new Date().toISOString(), mode: 'spot-only-aggressive-breakout', quoteCurrency: 'USDT', accountingCurrency: 'IDR', strategyVersion: COIN_STRATEGY_VERSION, marketRegime, pairsScanned: universe.length, universe, diagnostics, candidates, errors };
  fs.writeFileSync(path.join(process.cwd(), '.desk', 'latest-scan.json'), JSON.stringify(output, null, 2) + '\n'); console.log(JSON.stringify(output, null, 2));
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
