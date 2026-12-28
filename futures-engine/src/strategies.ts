import { clamp, computeIndicators, type ComputedIndicators } from './indicators.js';
import type {
  AgentDiagnosticDetail,
  BtcMacroRegime,
  ConvictionBreakdown,
  LeverageTier,
  OHLCV,
  Side,
  SignalCandidate,
  UniverseCoinDiagnostic,
} from './types.js';

export const DEFAULT_FEE_PER_SIDE = 0.0006; // 0.06% Futures taker + slippage assumption
export const SL_MIN_PCT = 0.012; // 1.2% floor (protects against fees & micro noise)
export const SL_MAX_PCT = 0.060; // 6.0% ceiling (prevents oversized spike stops)
export const SL_ATR_MULTIPLE = 1.5;
export const SMC_SL_ATR_MULTIPLE = 1.8; // Survives 1H stop-hunt wicks before continuation
export const TP1_R_MULTIPLE = 1.5; // Lock 50% + move to BE at +1.5R (stops cutting winners early)
export const CHANDELIER_TRAIL_ATR = 4.5; // Wider 4.5x 1H ATR runner prevents choking +2R..+3.6R MFE moves

// C7 All-Weather 4H Aggressive Breakout Asimetris (3-Year Validated 2024-2026:
// PF 1.28, +127.9%, 2024 Bull PF 1.46, 2025 Chop PF 1.22, 2026 Bear PF 1.18)
export const C7_LOOKBACK_BARS = 20;
export const C7_LONG_MIN_RVOL = 2.0; // Bull Buy-Stop Breakout
export const C7_SHORT_MIN_RVOL = 1.8; // Bear Sell-Limit Retest
export const C7_SHORT_MIN_BTC_ADX = 20; // Filters low-ADX chop on bear breakdowns
export const C7_CS_LONG_MIN = 0.75;
export const C7_CS_SHORT_MAX = 0.25;
export const C7_MAX_EXT_ATR = 1.2;
export const C7_MIN_RS = 0.02; // >= +2% vs BTC (Long) or <= -2% vs BTC (Short)
export const C7_STOP_MIN_PCT = 0.03; // 3.0% floor
export const C7_STOP_MAX_PCT = 0.05; // 5.0% ceiling
export const C7_TARGET_R = 3.0; // Fixed 100% Target 3.0R net (no premature BE/partial)
export const C7_TIME_STOP_HOURS = 192; // 48 bars x 4H = 8 days
export const SMC_SWEEP_LOOKBACK = 16;
export const SMC_MAX_BODY_ATR = 1.6;
export const SMC_CS_LONG_MIN = 0.60;
export const SMC_CS_SHORT_MAX = 0.40;

export function netTargetPrice(
  side: Side,
  entry: number,
  stop: number,
  multiple: number,
  fee = DEFAULT_FEE_PER_SIDE,
): number {
  if (side === 'long') {
    const netLoss = entry - stop + fee * (entry + stop);
    return (entry * (1 + fee) + multiple * netLoss) / (1 - fee);
  }
  const netLoss = stop - entry + fee * (entry + stop);
  return (entry * (1 - fee) - multiple * netLoss) / (1 + fee);
}

export function breakevenStopPrice(side: Side, entry: number, fee = DEFAULT_FEE_PER_SIDE): number {
  return side === 'long'
    ? entry * ((1 + fee) / (1 - fee) + 0.001)
    : entry * ((1 - fee) / (1 + fee) - 0.001);
}

/**
 * Volatility-Adaptive Structural Stop:
 * SL = max(structuralStopDistance, 1.5 * ATR), bounded to [1.2%, 6.0%].
 */
export function adaptiveStructuralStop(
  side: Side,
  entry: number,
  structuralStop: number,
  atrVal: number,
  minPct = SL_MIN_PCT,
  maxPct = SL_MAX_PCT,
): number {
  const structRisk =
    side === 'long'
      ? Math.max(0, (entry - structuralStop) / entry)
      : Math.max(0, (structuralStop - entry) / entry);
  const atrRisk = Math.max(0, (SL_ATR_MULTIPLE * atrVal) / entry);
  const riskPct = clamp(Math.max(structRisk, atrRisk), minPct, maxPct);
  return side === 'long' ? entry * (1 - riskPct) : entry * (1 + riskPct);
}

export function buildConviction(params: {
  side: Side;
  btcMacroBull: boolean;
  rvol: number;
  rsVsBtc: number;
  atrPct: number;
  closeStrength: number;
}): ConvictionBreakdown {
  const macroAligned = params.side === 'long' ? params.btcMacroBull : !params.btcMacroBull;
  const strongVolume = params.rvol >= 2.5;
  const strongRelativeStrength =
    params.side === 'long' ? params.rsVsBtc >= 0.025 : params.rsVsBtc <= -0.025;
  const idealVolatilityBand = params.atrPct >= 0.015 && params.atrPct <= 0.045;
  const decisiveClose =
    params.side === 'long' ? params.closeStrength >= 0.82 : params.closeStrength <= 0.18;

  const score =
    Number(macroAligned) +
    Number(strongVolume) +
    Number(strongRelativeStrength) +
    Number(idealVolatilityBand) +
    Number(decisiveClose);

  // Validated 3-year conviction tiers:
  // Score 0-1 -> Skip (PF 0.79 historical)
  // Score 2-3 -> 2x leverage, 1.0% risk (PF 1.41, WR 54.1%)
  // Score 4-5 -> 3x leverage, 1.5% risk (PF 1.67, WR 60.1%)
  let baseLeverage: LeverageTier = 0;
  let baseRiskPct = 0;
  if (score >= 4) {
    baseLeverage = 3;
    baseRiskPct = 0.015;
  } else if (score >= 2) {
    baseLeverage = 2;
    baseRiskPct = 0.01;
  }

  return {
    score,
    macroAligned,
    strongVolume,
    strongRelativeStrength,
    idealVolatilityBand,
    decisiveClose,
    baseLeverage,
    baseRiskPct,
  };
}

export function computeBtcRegimeAt(
  btc4h: ComputedIndicators,
  index: number,
): BtcMacroRegime | null {
  if (index < 200 || index >= btc4h.bars.length) return null;
  const bar = btc4h.bars[index]!;
  const ema9 = btc4h.ema9[index]!;
  const ema21 = btc4h.ema21[index]!;
  const ema200 = btc4h.ema200[index]!;
  const adx14 = btc4h.adx14[index]!;
  if (![ema9, ema21, ema200, adx14].every(Number.isFinite)) return null;

  const return24h = bar.close / btc4h.bars[index - 6]!.close - 1;
  const macroBull = bar.close >= ema200;
  const riskOn = ema9 >= ema21 && bar.close >= ema21 && adx14 >= 18;
  const riskOff = ema9 <= ema21 && bar.close <= ema21 && adx14 >= 18;

  return {
    timestamp: bar.timestamp,
    close: bar.close,
    ema9,
    ema21,
    ema200,
    adx14,
    return24h,
    macroBull,
    riskOn,
    riskOff,
  };
}

/**
 * Agen Core #1 (book ID 'wyckoff-4h'): C7 All-Weather 4H Aggressive Breakout Asimetris
 * Validated across 3 full macro regimes (2024 Bull PF 1.46, 2025 Chop PF 1.22, 2026 Bear PF 1.18;
 * Total 461 trades, PF 1.28, +127.9% at 1%/trade):
 * - Bull Macro (BTC >= 4H EMA200): Long via Buy-Stop Breakout (20-bar high, RVOL >= 2.0x, CS >= 0.75, RS >= +2%).
 * - Bear Macro (BTC < 4H EMA200 & ADX >= 20): Short via Sell-Limit Retest (20-bar low, RVOL >= 1.8x, CS <= 0.25, RS <= -2%).
 * - Both sides: SL 3-5% (1.5x ATR), Fixed 100% Target 3.0R net (no premature BE/partial), Time Stop 192h (8d), Leverage 1x-2x.
 */
export function evaluateWyckoff4HAt(
  symbol: string,
  d4: ComputedIndicators,
  index: number,
  btcRegime: BtcMacroRegime,
  options: {
    fee?: number;
    useFixedTp2?: boolean;
  } = {},
): SignalCandidate | null {
  const fee = options.fee ?? DEFAULT_FEE_PER_SIDE;

  if (index < 60 || index >= d4.bars.length) return null;
  const bar = d4.bars[index]!;
  const atrVal = d4.atr14[index]!;
  const ema9 = d4.ema9[index]!;
  const ema21 = d4.ema21[index]!;
  if (![atrVal, ema9, ema21].every(Number.isFinite) || atrVal <= 0) return null;

  const atrPct = atrVal / bar.close;
  if (atrPct > 0.08) return null;

  let priorHigh = -Infinity;
  let priorLow = Infinity;
  let volSum20 = 0;
  for (let k = index - C7_LOOKBACK_BARS; k < index; k++) {
    const prev = d4.bars[k]!;
    if (prev.high > priorHigh) priorHigh = prev.high;
    if (prev.low < priorLow) priorLow = prev.low;
    volSum20 += prev.volume;
  }

  const rvol20 = volSum20 > 0 ? bar.volume / (volSum20 / C7_LOOKBACK_BARS) : 0;
  const candleRange = Math.max(bar.high - bar.low, 1e-12);
  const closeStrength = (bar.close - bar.low) / candleRange;
  const pairRet24h = bar.close / d4.bars[index - 6]!.close - 1;
  const rsVsBtc = pairRet24h - btcRegime.return24h;
  const longExtensionAtr = (bar.close - priorHigh) / atrVal;
  const shortExtensionAtr = (priorLow - bar.close) / atrVal;

  // Bull Leg (A2): Buy-Stop Breakout when BTC >= 4H EMA200
  const longOk =
    btcRegime.macroBull &&
    btcRegime.return24h < 0.08 &&
    ema9 > ema21 &&
    bar.close > priorHigh &&
    longExtensionAtr <= C7_MAX_EXT_ATR &&
    rvol20 >= C7_LONG_MIN_RVOL &&
    closeStrength >= C7_CS_LONG_MIN &&
    rsVsBtc >= C7_MIN_RS;

  // Bear Leg (B2): Sell-Limit Retest Breakdown when BTC < 4H EMA200 & BTC ADX >= 20
  const shortOk =
    !longOk &&
    !btcRegime.macroBull &&
    btcRegime.adx14 >= C7_SHORT_MIN_BTC_ADX &&
    btcRegime.return24h > -0.08 &&
    ema9 < ema21 &&
    bar.close < priorLow &&
    shortExtensionAtr <= C7_MAX_EXT_ATR &&
    rvol20 >= C7_SHORT_MIN_RVOL &&
    closeStrength <= C7_CS_SHORT_MAX &&
    rsVsBtc <= -C7_MIN_RS;

  if (!longOk && !shortOk) return null;

  const side: Side = longOk ? 'long' : 'short';
  const rawConv = buildConviction({
    side,
    btcMacroBull: btcRegime.macroBull,
    rvol: rvol20,
    rsVsBtc,
    atrPct,
    closeStrength,
  });
  // C7 leverage cap: max 2x isolated (1.0% risk for score >= 3; 1x / 0.75% risk for score 1-2)
  const baseLeverage: LeverageTier = rawConv.score >= 3 ? 2 : 1;
  const baseRiskPct = baseLeverage === 2 ? 0.01 : 0.0075;
  const conviction: ConvictionBreakdown = {
    ...rawConv,
    baseLeverage,
    baseRiskPct,
  };

  if (side === 'long') {
    const trigger = bar.high * 1.0003;
    const stopPrice = adaptiveStructuralStop(
      'long',
      trigger,
      trigger,
      atrVal,
      C7_STOP_MIN_PCT,
      C7_STOP_MAX_PCT,
    );
    if (trigger <= stopPrice) return null;
    const targetPrice = netTargetPrice('long', trigger, stopPrice, C7_TARGET_R, fee);

    return {
      id: `wyckoff-4h-${symbol}-long-${bar.timestamp}`,
      agent: 'wyckoff-4h',
      symbol,
      side: 'long',
      orderType: 'stop',
      disablePartialTp: true,
      timeframe: '4h',
      signalBarAt: bar.timestamp,
      entryLow: trigger,
      entryHigh: trigger,
      stopPrice,
      tp1Price: targetPrice,
      tp2Price: null,
      trailAtrMultiple: 0,
      atrAtSignal: atrVal,
      atrPct,
      rvol: rvol20,
      rsVsBtc,
      closeStrength,
      expiryHours: 12, // 3 bars x 4H
      timeStopHours: C7_TIME_STOP_HOURS,
      conviction,
      confirmations: [
        `C7 4H Bull Buy-Stop Breakout (tembus high ${C7_LOOKBACK_BARS}-bar, ext +${longExtensionAtr.toFixed(2)} ATR, RVOL ${rvol20.toFixed(1)}x)`,
        `Selaras BTC Macro Bull · CS ${(closeStrength * 100).toFixed(0)}% · RS vs BTC +${(rsVsBtc * 100).toFixed(1)}%`,
        `SL ${(((trigger - stopPrice) / trigger) * 100).toFixed(1)}% · Fixed Target ${C7_TARGET_R}R · Conviction ${conviction.score}/5 -> Base ${conviction.baseLeverage}x`,
      ],
      reason: 'All-Weather 4H Breakout (Bull): Buy-Stop breakout 20-bar dengan RS kuat & target tetap 3.0R.',
    };
  } else {
    const entryLow = priorLow - atrVal * 0.1;
    const entryHigh = priorLow + atrVal * 0.15;
    const stopPrice = adaptiveStructuralStop(
      'short',
      entryLow,
      entryLow,
      atrVal,
      C7_STOP_MIN_PCT,
      C7_STOP_MAX_PCT,
    );
    if (stopPrice <= entryLow) return null;
    const targetPrice = netTargetPrice('short', entryLow, stopPrice, C7_TARGET_R, fee);
    if (targetPrice <= 0) return null;

    return {
      id: `wyckoff-4h-${symbol}-short-${bar.timestamp}`,
      agent: 'wyckoff-4h',
      symbol,
      side: 'short',
      orderType: 'limit',
      disablePartialTp: true,
      timeframe: '4h',
      signalBarAt: bar.timestamp,
      entryLow,
      entryHigh,
      stopPrice,
      tp1Price: targetPrice,
      tp2Price: null,
      trailAtrMultiple: 0,
      atrAtSignal: atrVal,
      atrPct,
      rvol: rvol20,
      rsVsBtc,
      closeStrength,
      expiryHours: 24, // 6 bars x 4H
      timeStopHours: C7_TIME_STOP_HOURS,
      conviction,
      confirmations: [
        `C7 4H Bear Sell-Limit Retest (jebol low ${C7_LOOKBACK_BARS}-bar, ext -${shortExtensionAtr.toFixed(2)} ATR, RVOL ${rvol20.toFixed(1)}x)`,
        `Selaras BTC Bear & ADX ${btcRegime.adx14.toFixed(1)} >= ${C7_SHORT_MIN_BTC_ADX} · CS ${(closeStrength * 100).toFixed(0)}% · RS ${(rsVsBtc * 100).toFixed(1)}%`,
        `SL ${(((stopPrice - entryLow) / entryLow) * 100).toFixed(1)}% · Fixed Target ${C7_TARGET_R}R · Conviction ${conviction.score}/5 -> Base ${conviction.baseLeverage}x`,
      ],
      reason: 'All-Weather 4H Breakdown (Bear): Sell-Limit retest breakdown 20-bar dengan ADX >= 20 & target tetap 3.0R.',
    };
  }
}

/**
 * Agen Booster #2: SMC 1H Macro-Aligned Liquidity Sweep Specialist (Short in Bear, Long in Bull)
 * - Strictly macro-aligned: Shorts when BTC < 4H EMA200 & 4H < EMA21; Longs when BTC >= 4H EMA200 & 4H > EMA21.
 * - Uses 16-bar 1H liquidity sweep, body < 1.6 ATR, CS >= 60% / <= 40%, SL 1.8 ATR, TP1 1.0R.
 * - Uses 4H ATR% (when supplied) for buildConviction so 1H signals are not penalized by the 4H volatility band.
 */
export function evaluateSmc1HBearAt(
  symbol: string,
  d1: ComputedIndicators,
  index1h: number,
  fourHourClose: number,
  fourHourEma21: number,
  btcRegime: BtcMacroRegime,
  fourHourAtr?: number,
): SignalCandidate | null {
  if (index1h < 55 || index1h >= d1.bars.length) return null;

  const reclaim = d1.bars[index1h]!;
  const sweep = d1.bars[index1h - 1]!;
  const atrVal = d1.atr14[index1h]!;
  if (!Number.isFinite(atrVal) || atrVal <= 0) return null;

  const atrPct1h = atrVal / reclaim.close;
  if (atrPct1h > 0.08) return null;
  if (Math.abs(reclaim.close - reclaim.open) / atrVal >= SMC_MAX_BODY_ATR) return null;

  let winLow = Infinity;
  let winHigh = -Infinity;
  for (let k = index1h - (SMC_SWEEP_LOOKBACK + 1); k < index1h - 1; k++) {
    const bar = d1.bars[k]!;
    if (bar.low < winLow) winLow = bar.low;
    if (bar.high > winHigh) winHigh = bar.high;
  }

  let volSum24 = 0;
  for (let k = index1h - 24; k < index1h; k++) volSum24 += d1.bars[k]!.volume;
  const rvol24 = volSum24 > 0 ? reclaim.volume / (volSum24 / 24) : 0;

  const range = Math.max(reclaim.high - reclaim.low, 1e-12);
  const closeStrength = (reclaim.close - reclaim.low) / range;
  const pairRet24h = reclaim.close / d1.bars[index1h - 24]!.close - 1;
  const rsVsBtc = pairRet24h - btcRegime.return24h;

  const longOk =
    btcRegime.macroBull &&
    btcRegime.return24h >= -0.035 &&
    sweep.low < winLow &&
    reclaim.close > sweep.high &&
    reclaim.close > reclaim.open &&
    closeStrength >= SMC_CS_LONG_MIN &&
    fourHourClose > fourHourEma21;

  const shortOk =
    !longOk &&
    !btcRegime.macroBull &&
    btcRegime.return24h <= 0.035 &&
    sweep.high > winHigh &&
    reclaim.close < sweep.low &&
    reclaim.close < reclaim.open &&
    closeStrength <= SMC_CS_SHORT_MAX &&
    fourHourClose < fourHourEma21;

  if (!longOk && !shortOk) return null;

  const side: Side = longOk ? 'long' : 'short';
  const atrPctForConv =
    fourHourAtr != null && Number.isFinite(fourHourAtr) && fourHourClose > 0
      ? fourHourAtr / fourHourClose
      : atrPct1h * 2;
  const conviction = buildConviction({
    side,
    btcMacroBull: btcRegime.macroBull,
    rvol: rvol24,
    rsVsBtc,
    atrPct: atrPctForConv,
    closeStrength,
  });

  const mid = (reclaim.high + reclaim.low) / 2;
  const slAtrScale = SMC_SL_ATR_MULTIPLE / SL_ATR_MULTIPLE;

  if (side === 'long') {
    const entryHigh = mid;
    const entryLow = mid - atrVal * 0.15;
    const structStop = Math.min(sweep.low - atrVal * 0.15, entryHigh - atrVal * 1.2);
    const stopPrice = adaptiveStructuralStop('long', entryHigh, structStop, atrVal * slAtrScale);
    const initRisk = entryHigh - stopPrice;
    if (initRisk <= 0) return null;
    const tp1Price = entryHigh + initRisk * TP1_R_MULTIPLE;

    return {
      id: `smc-1h-bear-${symbol}-long-${reclaim.timestamp}`,
      agent: 'smc-1h-bear',
      symbol,
      side: 'long',
      timeframe: '1h',
      signalBarAt: reclaim.timestamp,
      entryLow,
      entryHigh,
      stopPrice,
      tp1Price,
      tp2Price: null, // Uncapped Chandelier 3.0x ATR runner (Plan F)
      trailAtrMultiple: CHANDELIER_TRAIL_ATR,
      atrAtSignal: atrVal,
      atrPct: atrPctForConv,
      rvol: rvol24,
      rsVsBtc,
      closeStrength,
      expiryHours: 6,
      timeStopHours: 168,
      conviction,
      confirmations: [
        `SMC 1H Long Sweep & Reclaim (${SMC_SWEEP_LOOKBACK}h low swept, close strength ${(closeStrength * 100).toFixed(0)}%)`,
        `Bias 4H di atas EMA21 · Selaras Bull Regime BTC >= EMA200`,
        `SL ${SMC_SL_ATR_MULTIPLE}x ATR · TP1 ${TP1_R_MULTIPLE}R · Conviction ${conviction.score}/5 -> Base ${conviction.baseLeverage}x`,
      ],
      reason: 'SMC 1H Macro-Aligned Long: sapuan likuiditas 16 jam yang langsung direbut kembali.',
    };
  } else {
    const entryLow = mid;
    const entryHigh = mid + atrVal * 0.15;
    const structStop = Math.max(sweep.high + atrVal * 0.15, entryLow + atrVal * 1.2);
    const stopPrice = adaptiveStructuralStop('short', entryLow, structStop, atrVal * slAtrScale);
    const initRisk = stopPrice - entryLow;
    if (initRisk <= 0) return null;
    const tp1Price = entryLow - initRisk * TP1_R_MULTIPLE;
    if (tp1Price <= 0) return null;

    return {
      id: `smc-1h-bear-${symbol}-short-${reclaim.timestamp}`,
      agent: 'smc-1h-bear',
      symbol,
      side: 'short',
      timeframe: '1h',
      signalBarAt: reclaim.timestamp,
      entryLow,
      entryHigh,
      stopPrice,
      tp1Price,
      tp2Price: null,
      trailAtrMultiple: CHANDELIER_TRAIL_ATR,
      atrAtSignal: atrVal,
      atrPct: atrPctForConv,
      rvol: rvol24,
      rsVsBtc,
      closeStrength,
      expiryHours: 6,
      timeStopHours: 168,
      conviction,
      confirmations: [
        `SMC 1H Short Sweep & Rejection (${SMC_SWEEP_LOOKBACK}h high swept, close strength ${(closeStrength * 100).toFixed(0)}%)`,
        `Bias 4H di bawah EMA21 · Selaras Bear Regime BTC < EMA200`,
        `SL ${SMC_SL_ATR_MULTIPLE}x ATR · TP1 ${TP1_R_MULTIPLE}R · Conviction ${conviction.score}/5 -> Base ${conviction.baseLeverage}x`,
      ],
      reason: 'SMC 1H Macro-Aligned Short: sapuan likuiditas atas 16 jam diikuti rejection kuat.',
    };
  }
}

export function extractLatestClosedBars(rawBars: OHLCV[]): OHLCV[] {
  // Drop the currently forming live bar so signals never repaint
  return rawBars.length > 1 ? rawBars.slice(0, -1) : rawBars;
}

/**
 * Produces human-readable pass/fail diagnostics for BOTH Wyckoff-4H and SMC-1H-Bear
 * on a given coin so the dashboard can transparently display WHY a coin did or did not trigger.
 */
export function diagnoseCoinAt(
  symbol: string,
  d4: ComputedIndicators,
  d1: ComputedIndicators,
  btcRegime: BtcMacroRegime,
  livePrice?: number,
): UniverseCoinDiagnostic {
  const i4 = d4.bars.length - 1;
  const i1 = d1.bars.length - 1;
  const b4 = d4.bars[i4]!;
  const a4 = d4.atr14[i4] ?? 0;
  const e9 = d4.ema9[i4] ?? b4.close;
  const e21 = d4.ema21[i4] ?? b4.close;
  const lastPrice = livePrice && livePrice > 0 ? livePrice : b4.close;
  const change24hPct = i4 >= 6 ? (b4.close / d4.bars[i4 - 6]!.close - 1) * 100 : 0;
  const rsVsBtc = change24hPct / 100 - btcRegime.return24h;
  const atr4hPct = b4.close > 0 ? (a4 / b4.close) * 100 : 0;

  let rangeHigh = -Infinity;
  let rangeLow = Infinity;
  let v20 = 0;
  for (let k = Math.max(0, i4 - C7_LOOKBACK_BARS); k < i4; k++) {
    if (d4.bars[k]!.high > rangeHigh) rangeHigh = d4.bars[k]!.high;
    if (d4.bars[k]!.low < rangeLow) rangeLow = d4.bars[k]!.low;
    v20 += d4.bars[k]!.volume;
  }
  const rvol4h = v20 > 0 ? b4.volume / (v20 / C7_LOOKBACK_BARS) : 0;
  const cs4 = (b4.close - b4.low) / Math.max(b4.high - b4.low, 1e-12);

  const trend4h: UniverseCoinDiagnostic['trend4h'] =
    e9 > e21 && b4.close > e21 ? 'UPTREND' : e9 < e21 && b4.close < e21 ? 'DOWNTREND' : 'SIDEWAYS';

  // --- Core 4H All-Weather Aggressive Breakout (C7) Diagnostic ---
  const wykSig = evaluateWyckoff4HAt(symbol, d4, i4, btcRegime);
  const wykBias: Side = btcRegime.macroBull ? 'long' : 'short';
  const wykPass: string[] = [];
  const wykFail: string[] = [];

  if (atr4hPct <= 8) wykPass.push(`Volatilitas aman (ATR ${atr4hPct.toFixed(2)}% ≤ 8%)`);
  else wykFail.push(`Volatilitas ekstrem (ATR ${atr4hPct.toFixed(2)}% > 8%)`);

  if (wykBias === 'long') {
    wykPass.push('BTC Macro Bull (≥ 4H EMA200 → mode Buy-Stop Breakout)');
    if (e9 > e21) wykPass.push('Tren 4H bullish (EMA9 > EMA21)');
    else wykFail.push('Tren 4H belum bullish (EMA9 ≤ EMA21)');
    if (rvol4h >= C7_LONG_MIN_RVOL) wykPass.push(`Volume kuat (RVOL ${rvol4h.toFixed(2)}x ≥ ${C7_LONG_MIN_RVOL}x)`);
    else wykFail.push(`Volume kurang (RVOL ${rvol4h.toFixed(2)}x < ${C7_LONG_MIN_RVOL}x)`);
    if (b4.close > rangeHigh) {
      const ext = a4 > 0 ? (b4.close - rangeHigh) / a4 : 99;
      if (ext <= C7_MAX_EXT_ATR) wykPass.push(`Breakout 20-bar sehat (+${ext.toFixed(2)} ATR ≤ ${C7_MAX_EXT_ATR})`);
      else wykFail.push(`Breakout terlalu extended (+${ext.toFixed(2)} ATR > ${C7_MAX_EXT_ATR})`);
    } else wykFail.push(`Close belum tembus High 20-bar ($${rangeHigh.toFixed(rangeHigh >= 10 ? 2 : 4)})`);
    if (cs4 >= C7_CS_LONG_MIN) wykPass.push(`Close strength kuat (${(cs4 * 100).toFixed(0)}% ≥ ${C7_CS_LONG_MIN * 100}%)`);
    else wykFail.push(`Close strength lemah (${(cs4 * 100).toFixed(0)}% < ${C7_CS_LONG_MIN * 100}%)`);
    if (rsVsBtc >= C7_MIN_RS) wykPass.push(`RS 24j outperform BTC (+${(rsVsBtc * 100).toFixed(1)}% ≥ +2.0%)`);
    else wykFail.push(`RS 24j belum kuat (${(rsVsBtc * 100).toFixed(1)}% < +2.0%)`);
  } else {
    wykPass.push('BTC Macro Bear (< 4H EMA200 → mode Sell-Limit Retest)');
    if (btcRegime.adx14 >= C7_SHORT_MIN_BTC_ADX) wykPass.push(`BTC ADX tren kuat (${btcRegime.adx14.toFixed(1)} ≥ ${C7_SHORT_MIN_BTC_ADX})`);
    else wykFail.push(`BTC sedang chop (ADX ${btcRegime.adx14.toFixed(1)} < ${C7_SHORT_MIN_BTC_ADX})`);
    if (e9 < e21) wykPass.push('Tren 4H bearish (EMA9 < EMA21)');
    else wykFail.push('Tren 4H belum bearish (EMA9 ≥ EMA21)');
    if (rvol4h >= C7_SHORT_MIN_RVOL) wykPass.push(`Volume kuat (RVOL ${rvol4h.toFixed(2)}x ≥ ${C7_SHORT_MIN_RVOL}x)`);
    else wykFail.push(`Volume kurang (RVOL ${rvol4h.toFixed(2)}x < ${C7_SHORT_MIN_RVOL}x)`);
    if (b4.close < rangeLow) {
      const ext = a4 > 0 ? (rangeLow - b4.close) / a4 : 99;
      if (ext <= C7_MAX_EXT_ATR) wykPass.push(`Breakdown 20-bar sehat (-${ext.toFixed(2)} ATR ≤ ${C7_MAX_EXT_ATR})`);
      else wykFail.push(`Breakdown terlalu extended (-${ext.toFixed(2)} ATR > ${C7_MAX_EXT_ATR})`);
    } else wykFail.push(`Close belum jebol Low 20-bar ($${rangeLow.toFixed(rangeLow >= 10 ? 2 : 4)})`);
    if (cs4 <= C7_CS_SHORT_MAX) wykPass.push(`Close strength bearish kuat (${(cs4 * 100).toFixed(0)}% ≤ ${C7_CS_SHORT_MAX * 100}%)`);
    else wykFail.push(`Close strength kurang bearish (${(cs4 * 100).toFixed(0)}% > ${C7_CS_SHORT_MAX * 100}%)`);
    if (rsVsBtc <= -C7_MIN_RS) wykPass.push(`RS 24j lebih lemah dari BTC (${(rsVsBtc * 100).toFixed(1)}% ≤ -2.0%)`);
    else wykFail.push(`RS 24j belum cukup lemah (${(rsVsBtc * 100).toFixed(1)}% > -2.0%)`);
  }

  let wykStatus: AgentDiagnosticDetail['status'] = 'WAIT';
  if (wykSig) {
    if (wykSig.conviction.baseLeverage > 0) {
      wykStatus = 'SIGNAL';
      wykPass.push(`C7 ${wykSig.orderType === 'stop' ? 'Buy-Stop' : 'Sell-Limit'} · Conv ${wykSig.conviction.score}/5 -> Base ${wykSig.conviction.baseLeverage}x`);
    } else {
      wykStatus = 'LOW_CONVICTION';
      wykFail.push(`Skor Conviction terlalu rendah (${wykSig.conviction.score}/5)`);
    }
  }

  // --- SMC-1H Macro-Aligned Diagnostic ---
  const smcPass: string[] = [];
  const smcFail: string[] = [];
  let smcStatus: AgentDiagnosticDetail['status'] = 'WAIT';
  const smcBias: Side = btcRegime.macroBull ? 'long' : 'short';

  smcPass.push(btcRegime.macroBull ? 'Rezim Bull aktif (BTC ≥ 4H EMA200 -> cari Long)' : 'Rezim Bear aktif (BTC < 4H EMA200 -> cari Short)');
  const smcSig = evaluateSmc1HBearAt(symbol, d1, i1, b4.close, e21, btcRegime, a4);
  const reclaim = d1.bars[i1]!;
  const sweep = d1.bars[i1 - 1]!;
  const a1 = d1.atr14[i1] ?? 0;
  let winLo = Infinity;
  let winHi = -Infinity;
  for (let k = Math.max(0, i1 - (SMC_SWEEP_LOOKBACK + 1)); k < i1 - 1; k++) {
    if (d1.bars[k]!.low < winLo) winLo = d1.bars[k]!.low;
    if (d1.bars[k]!.high > winHi) winHi = d1.bars[k]!.high;
  }
  const cs1 = (reclaim.close - reclaim.low) / Math.max(reclaim.high - reclaim.low, 1e-12);
  const bodyAtr = a1 > 0 ? Math.abs(reclaim.close - reclaim.open) / a1 : 99;

  if (bodyAtr < SMC_MAX_BODY_ATR) smcPass.push(`Body reclaim sehat (${bodyAtr.toFixed(2)} ATR < ${SMC_MAX_BODY_ATR})`);
  else smcFail.push(`Body reclaim terlalu panjang (${bodyAtr.toFixed(2)} ATR ≥ ${SMC_MAX_BODY_ATR})`);

  if (smcBias === 'long') {
    if (b4.close > e21) smcPass.push('Bias 4H di atas EMA21');
    else smcFail.push('4H Close masih di bawah EMA21');
    if (sweep.low < winLo) smcPass.push(`Terjadi Sweep Low ${SMC_SWEEP_LOOKBACK} jam`);
    else smcFail.push(`Belum ada Sweep Low ${SMC_SWEEP_LOOKBACK} jam`);
    if (reclaim.close > sweep.high && reclaim.close > reclaim.open && cs1 >= SMC_CS_LONG_MIN) {
      smcPass.push(`Reclaim bullish kuat (${(cs1 * 100).toFixed(0)}%)`);
    } else {
      smcFail.push(`Belum reclaim di atas sweep high / CS ${(cs1 * 100).toFixed(0)}% < ${SMC_CS_LONG_MIN * 100}%`);
    }
  } else {
    if (b4.close < e21) smcPass.push('Bias 4H di bawah EMA21');
    else smcFail.push('4H Close masih di atas EMA21');
    if (sweep.high > winHi) smcPass.push(`Terjadi Sweep High ${SMC_SWEEP_LOOKBACK} jam`);
    else smcFail.push(`Belum ada Sweep High ${SMC_SWEEP_LOOKBACK} jam`);
    if (reclaim.close < sweep.low && reclaim.close < reclaim.open && cs1 <= SMC_CS_SHORT_MAX) {
      smcPass.push(`Rejection bearish kuat (${(cs1 * 100).toFixed(0)}%)`);
    } else {
      smcFail.push(`Belum rejection di bawah sweep low / CS ${(cs1 * 100).toFixed(0)}% > ${SMC_CS_SHORT_MAX * 100}%`);
    }
  }

  if (smcSig) {
    if (smcSig.conviction.baseLeverage > 0) {
      smcStatus = 'SIGNAL';
      smcPass.push(`Conviction ${smcSig.conviction.score}/5 -> Base ${smcSig.conviction.baseLeverage}x`);
    } else {
      smcStatus = 'LOW_CONVICTION';
      smcFail.push(`Skor Conviction terlalu rendah (${smcSig.conviction.score}/5, min 2/5)`);
    }
  }

  return {
    symbol,
    lastPrice,
    change24hPct: Number(change24hPct.toFixed(2)),
    trend4h,
    atr4hPct: Number(atr4hPct.toFixed(2)),
    rvol4h: Number(rvol4h.toFixed(2)),
    rsVsBtcPct: Number((rsVsBtc * 100).toFixed(2)),
    wyckoff4h: {
      status: wykStatus,
      directionBias: wykBias,
      passedChecks: wykPass,
      failedChecks: wykFail,
    },
    smc1hBear: {
      status: smcStatus,
      directionBias: smcBias,
      passedChecks: smcPass,
      failedChecks: smcFail,
    },
  };
}
