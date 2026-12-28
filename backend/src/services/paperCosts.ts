import prisma from '../lib/prisma';
import { binance, FundingRateRow } from './binance';
import { Kline, Side } from '../types';
import { dirSign } from './gridUtils';
import { slippageCost } from './backtest';

// ── 가상 거래 펀딩비·수수료·체결 밀림 ─────────────────────────────────────
// 가상 지갑은 체결이 실제로 없으므로, 청산된 거래마다 실거래와 같은 기준으로 비용을 계산해 기록하고 지갑 잔고에 반영:
//   수수료 = 시장가(테이커) 0.05% × (진입·그리드 체결 금액 + 청산 금액)
//   펀딩비 = 보유 중 정산 시각마다 펀딩비율 × 그 시점 보유 수량 × 마크가격 (숏은 펀딩비가 양수면 받음, 음수면 냄)
//   체결 밀림 = 시장가 0.1%, 익절·손절처럼 가격이 닿아 발동되는 주문 0.5% (실거래 측정값, 백테스트와 같은 식)
//              도입 전에 이미 정산된 거래(feesSynced)는 다시 계산하지 않으므로 0으로 남음
// 체결 이력(fills)이 있으면 그대로 쓰고, 도입 전 기록은 그리드 체결 시각을 1시간 캔들로 추정(feesEstimated)
// 백그라운드에서 코인 단위로 처리: 펀딩비 이력·캔들을 코인당 한 번만 받아 그 코인의 미처리 거래를 한꺼번에 계산

const TAKER_FEE_RATE = 0.0005;
const H = 3_600_000;

export interface Fill { time: number; qty: number }

interface LogRow {
  id: string; walletId: string; symbol: string; side: string;
  entryTime: Date; exitTime: Date; entryPrice: number; avgEntryPrice: number; exitPrice: number;
  entryAmountUsdt: number; totalEntryUsdt: number; gridsFilled: number; leverage: number; fills: unknown; exitReason: string;
}

// 도입 전 기록: 그리드 가격을 평균단가로 역산 (진입가에서 등간격이라고 가정, 레벨마다 같은 금액 체결 → 평균단가 = 조화평균)
function estimateGridPrices(e: number, avg: number, n: number, side: Side): number[] {
  if (n <= 0 || !(avg > 0) || !(e > 0)) return [];
  const dir = dirSign(side);
  const prices = (s: number) => Array.from({ length: n }, (_, k) => e * (1 + dir * (k + 1) * s));
  const harmonic = (ps: number[]) => (n + 1) / (1 / e + ps.reduce((a, p) => a + 1 / p, 0));
  // 숏은 s가 커질수록 평균단가 증가, 롱은 감소 → 이분 탐색
  let lo = 0, hi = side === 'SHORT' ? 5 : 0.9;
  for (let it = 0; it < 60; it++) {
    const mid = (lo + hi) / 2;
    const a = harmonic(prices(mid));
    const tooFar = side === 'SHORT' ? a > avg : a < avg;
    if (tooFar) hi = mid; else lo = mid;
  }
  return prices((lo + hi) / 2);
}

// 체결 이력 (실제 기록 또는 추정)
function buildFills(log: LogRow, k1h: Kline[] | null): { fills: { time: number; qty: number; price: number }[]; estimated: boolean } {
  const notional = log.entryAmountUsdt * log.leverage;
  const recorded = Array.isArray(log.fills) ? (log.fills as Fill[]) : [];
  if (recorded.length > 0) {
    return { fills: recorded.map(f => ({ time: f.time, qty: f.qty, price: f.qty > 0 ? notional / f.qty : log.entryPrice })), estimated: false };
  }
  const side = (log.side as Side) ?? 'SHORT';
  const t0 = log.entryTime.getTime(), t1 = log.exitTime.getTime();
  const fills = [{ time: t0, qty: notional / log.entryPrice, price: log.entryPrice }];
  const grids = estimateGridPrices(log.entryPrice, log.avgEntryPrice, log.gridsFilled, side);
  for (const gp of grids) {
    // 진입 이후 처음 그 가격에 닿은 1시간 캔들 시각 (못 찾으면 보수적으로 진입 시각)
    let time = t0;
    if (k1h) {
      const hit = k1h.find(k => k.openTime + H > t0 && k.openTime <= t1 && (side === 'SHORT' ? k.high >= gp : k.low <= gp));
      if (hit) time = Math.max(t0, hit.openTime);
    }
    fills.push({ time, qty: notional / gp, price: gp });
  }
  return { fills, estimated: log.gridsFilled > 0 };
}

export function computeCosts(log: LogRow, funding: FundingRateRow[], k1h: Kline[] | null) {
  const side = (log.side as Side) ?? 'SHORT';
  const { fills, estimated } = buildFills(log, k1h);
  const totalQty = fills.reduce((a, f) => a + f.qty, 0);
  const entryNotional = fills.reduce((a, f) => a + f.qty * f.price, 0);
  const commission = -TAKER_FEE_RATE * (entryNotional + totalQty * log.exitPrice);
  const slippage = slippageCost(entryNotional, totalQty * log.exitPrice, log.exitReason);
  const t0 = log.entryTime.getTime(), t1 = log.exitTime.getTime();
  let fundingFee = 0;
  for (const r of funding) {
    if (r.fundingTime <= t0 || r.fundingTime > t1) continue;
    const qty = fills.reduce((a, f) => a + (f.time < r.fundingTime ? f.qty : 0), 0);
    const price = r.markPrice ?? log.avgEntryPrice ?? log.entryPrice;
    fundingFee += r.fundingRate * qty * price * dirSign(side);
  }
  return { fundingFee, commission, slippage, estimated };
}

// ── 백그라운드 처리 ──────────────────────────────────────────
const LOG_SELECT = {
  id: true, walletId: true, symbol: true, side: true, entryTime: true, exitTime: true, entryPrice: true, avgEntryPrice: true,
  exitPrice: true, entryAmountUsdt: true, totalEntryUsdt: true, gridsFilled: true, leverage: true, fills: true, exitReason: true,
} as const;
const SYMBOLS_PER_RUN = 10;
let running = false;

export async function syncPaperFees(): Promise<{ symbols: number; logs: number }> {
  if (running) return { symbols: 0, logs: 0 };
  running = true;
  let done = 0;
  try {
    const cutoff = new Date(Date.now() - 2 * 60_000);   // 방금 청산된 거래는 펀딩 정산 반영 후에
    const groups = await prisma.paperTradeLog.groupBy({
      by: ['symbol'], where: { feesSynced: false, exitTime: { lt: cutoff } },
      _count: { _all: true }, orderBy: { symbol: 'asc' }, take: SYMBOLS_PER_RUN,
    });
    for (const g of groups) {
      const logs = (await prisma.paperTradeLog.findMany({
        where: { symbol: g.symbol, feesSynced: false, exitTime: { lt: cutoff } }, select: LOG_SELECT,
      })) as LogRow[];
      if (logs.length === 0) continue;
      const minEntry = Math.min(...logs.map(l => l.entryTime.getTime()));
      const maxExit = Math.max(...logs.map(l => l.exitTime.getTime()));
      // 펀딩비 이력 (상장폐지 등으로 못 받으면 펀딩 0으로 처리 — 수수료는 계산 가능)
      const funding = (await binance.getFundingRateHistory(g.symbol, minEntry - 1, true).catch(() => null)) ?? [];
      // 도입 전 그리드 거래가 있을 때만 캔들 (그리드 체결 시각 추정용)
      const needK = logs.some(l => l.gridsFilled > 0 && !(Array.isArray(l.fills) && (l.fills as unknown[]).length > 0));
      const k1h = needK ? await binance.getFuturesKlinesRange(g.symbol, '1h', minEntry - H, maxExit + H).catch(() => null) : null;
      for (const log of logs) {
        const c = computeCosts(log, funding, k1h);
        await prisma.$transaction([
          prisma.paperTradeLog.update({
            where: { id: log.id },
            data: { fundingFee: c.fundingFee, commission: c.commission, slippage: c.slippage, feesSynced: true, feesEstimated: c.estimated },
          }),
          // 지갑 잔고에도 같은 금액 반영 (대부분 음수 = 차감)
          prisma.paperWallet.update({ where: { id: log.walletId }, data: { balance: { increment: c.fundingFee + c.commission + c.slippage } } }),
        ]);
        done++;
      }
    }
    return { symbols: groups.length, logs: done };
  } finally {
    running = false;
  }
}

export function startPaperFeeSync() {
  const tick = () => syncPaperFees()
    .then(r => { if (r.logs > 0) console.log(`[paper-fees] 가상 거래 펀딩비·수수료·체결 밀림 반영: 코인 ${r.symbols}개, 거래 ${r.logs}건`); })
    .catch(e => console.error('[paper-fees] 실패', e?.message ?? e));
  setTimeout(tick, 3 * 60_000);    // 서버 시작 직후 스캐너 복구와 겹치지 않게
  setInterval(tick, 2 * 60_000);
}
