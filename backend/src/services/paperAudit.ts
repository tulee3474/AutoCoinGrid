// ── 가상거래 허위 익절 점검·보정 ──────────────────────────────────
// 그리드가 체결되면 익절가가 바뀌는데, 체결 "전" 캔들의 저가를 새 익절가와 비교해 실제로는 닿은 적 없는
// 가격에 익절한 것으로 기록되던 버그(원인 수정: paperTpSl.ts)의 과거 기록 정리용.
//   1) 점검: 읽기만 함. 그리드 체결 후 가격이 익절가에 닿은 적이 있는지 1시간봉으로 확인하고,
//      닿지 않았으면 같은 진입 시각·가격·전략 설정으로 다시 계산해 실제 결과를 추정
//   2) 보정: 점검 목록 중 결과가 확정된 거래만 새 결과로 교체하고 지갑 잔고에 차액 반영.
//      원래 값은 correctedFrom에 남김 (되돌리기용)
import { Prisma } from '@prisma/client';
import prisma from '../lib/prisma';
import { binance } from './binance';
import { simulateEntryAt } from './backtest';
import { calcPdfGridPrices, calcPdfAvgEntry } from './gridUtils';
import { Kline, Side, TradeConfig, BacktestTrade } from '../types';

const H = 3_600_000;
const TOUCH_TOL = 0.004;   // 마크가격과 캔들(체결가)의 차이 허용 — 이만큼 가까우면 닿은 것으로 봄

// 체결 밀림 비용 도입 전에 정산된 기록(slippage 0)은 다시 계산한 결과에도 넣지 않는다 — 과거 기록은 원래 기준 유지
const hasSlip = (l: Pick<LogRow, 'feesSynced' | 'slippage'>) => !l.feesSynced || l.slippage !== 0;
const simNet = (t: BacktestTrade, slip: boolean) => t.pnlUsdt + t.commissionUsdt + t.fundingUsdt + (slip ? t.slippageUsdt : 0);
const recordedNet = (l: Pick<LogRow, 'pnlUsdt' | 'fundingFee' | 'commission' | 'slippage' | 'feesSynced'>) =>
  l.pnlUsdt + (l.feesSynced ? l.fundingFee + l.commission + l.slippage : 0);

export type AuditStatus =
  | 'fixable'     // 허위 익절 + 실제 결과 확정 → 보정 대상
  | 'open'        // 허위 익절이지만 다시 계산하면 아직 청산 전 → 보정하지 않음
  | 'uncertain';  // 허위 익절이지만 당시 전략 설정을 확인할 수 없음 → 보정하지 않음

export interface AuditItem {
  id: string; email: string; walletId: string; strategyName: string; symbol: string; side: string;
  entryTime: number; exitTime: number; exitPrice: number; netUsdt: number;
  status: AuditStatus; note?: string;
  fix?: { exitTime: number; exitPrice: number; exitReason: string; netUsdt: number; sim: BacktestTrade };
}
export interface AuditReport {
  at: number;
  checked: number;       // 그리드 체결 후 익절로 기록된 거래
  legit: number;         // 가격이 실제로 닿음
  skipped: number;       // 캔들이 없어 확인 불가
  items: AuditItem[];    // 허위 익절
}

interface LogRow {
  id: string; walletId: string; strategyName: string; symbol: string; side: string;
  entryTime: Date; exitTime: Date; entryPrice: number; avgEntryPrice: number; exitPrice: number;
  gridsFilled: number; leverage: number; entryAmountUsdt: number;
  pnlUsdt: number; fundingFee: number; commission: number; slippage: number; feesSynced: boolean;
}

// 기록된 평균단가가 나오는 그리드 간격(%)을 역산 → 마지막으로 체결된 그리드 가격까지 계산
export function solveGrid(l: Pick<LogRow, 'entryPrice' | 'avgEntryPrice' | 'gridsFilled' | 'leverage'>, side: Side): { spacing: number; last: number } | null {
  const avgAt = (sp: number) => calcPdfAvgEntry(l.entryPrice, calcPdfGridPrices(l.entryPrice, l.leverage, l.gridsFilled, sp, side));
  const over = (sp: number) => (side === 'SHORT' ? avgAt(sp) > l.avgEntryPrice : avgAt(sp) < l.avgEntryPrice);
  let lo = 0, hi = side === 'SHORT' ? 1000 : 99 * l.leverage;
  if (!(l.avgEntryPrice > 0) || !over(hi) || Math.abs(l.avgEntryPrice / l.entryPrice - 1) < 1e-4) return null;
  for (let i = 0; i < 60; i++) { const mid = (lo + hi) / 2; if (over(mid)) hi = mid; else lo = mid; }
  const spacing = (lo + hi) / 2;
  return { spacing, last: calcPdfGridPrices(l.entryPrice, l.leverage, l.gridsFilled, spacing, side)[l.gridsFilled - 1] };
}

/** 그리드에 닿은 캔들부터 청산까지 익절가에 닿은 적이 있으면 true, 없으면 false, 그리드 도달을 확인할 수 없으면 null */
export function tookProfitForReal(l: Pick<LogRow, 'entryTime' | 'exitTime' | 'exitPrice'>, gridPrice: number, klines: Kline[], side: Side): boolean | null {
  const life = klines.filter(k => k.openTime + H > l.entryTime.getTime() && k.openTime <= l.exitTime.getTime());
  const s = side === 'SHORT' ? 1 : -1;
  const from = life.findIndex(k => (s > 0 ? k.high >= gridPrice * (1 - TOUCH_TOL) : k.low <= gridPrice * (1 + TOUCH_TOL)));
  if (from < 0) return null;
  // 그리드에 닿은 캔들은 안에서의 순서를 알 수 없으므로 포함 (의심스러우면 정상으로 봄)
  return life.slice(from).some(k => (s > 0 ? k.low <= l.exitPrice * (1 + TOUCH_TOL) : k.high >= l.exitPrice * (1 - TOUCH_TOL)));
}

// 지금 전략 설정이 그 거래의 익절폭·그리드 간격과 맞는지 — 다르면 당시 설정이 아니라 다시 계산할 수 없음
function configMismatch(l: LogRow, t: TradeConfig | undefined, spacing: number): string | null {
  if (!t) return '전략이 삭제됨';
  if (t.gridEnabled === false || t.gridLevels < l.gridsFilled) return '그리드 개수 설정이 다름';
  if (t.leverage !== l.leverage) return '레버리지 설정이 다름';
  if (Math.abs(t.gridSpacing - spacing) > 1) return `그리드 간격이 다름 (당시 ${spacing.toFixed(0)}%, 지금 ${t.gridSpacing}%)`;
  const tp = Math.abs(1 - l.exitPrice / l.avgEntryPrice) * 100;
  if (Math.abs(t.takeProfitPct - tp) > 0.3) return `익절 설정이 다름 (당시 ${tp.toFixed(1)}%, 지금 ${t.takeProfitPct}%)`;
  return null;
}

let running: { done: number; total: number; startedAt: number } | null = null;
let last: AuditReport | null = null;
let lastError: string | null = null;
export const auditState = () => ({ running, report: last, error: lastError });

export function startAudit(): void {
  if (running) return;
  running = { done: 0, total: 0, startedAt: Date.now() };
  lastError = null;
  runAudit().then(r => { last = r; }).catch(e => { lastError = e?.message ?? String(e); console.error('[paper-audit] 점검 실패', e); }).finally(() => { running = null; });
}

export async function runAudit(): Promise<AuditReport> {
  const logs: LogRow[] = await prisma.paperTradeLog.findMany({
    where: { exitReason: 'takeProfit', gridsFilled: { gt: 0 }, correctedFrom: { equals: Prisma.DbNull } },
  });
  const wallets = await prisma.paperWallet.findMany({ select: { id: true, userId: true, user: { select: { email: true } } } });
  const owner = new Map(wallets.map(w => [w.id, { userId: w.userId, email: w.user.email }]));
  const strategies = await prisma.strategy.findMany({ select: { userId: true, name: true, trade: true } });
  const trades = new Map(strategies.map(s => [`${s.userId}|${s.name}`, s.trade as unknown as TradeConfig]));

  const bySym = new Map<string, LogRow[]>();
  for (const l of logs) (bySym.get(l.symbol) ?? bySym.set(l.symbol, []).get(l.symbol)!).push(l);
  if (running) running.total = bySym.size;
  const report: AuditReport = { at: Date.now(), checked: logs.length, legit: 0, skipped: 0, items: [] };

  for (const [symbol, list] of bySym) {
    try {
      const minT = Math.min(...list.map(l => l.entryTime.getTime()));
      const klines = await binance.getFuturesKlinesRange(symbol, '1h', minT - 2 * H);
      for (const l of list) {
        const side = (l.side as Side) ?? 'SHORT';
        const grid = solveGrid(l, side);
        const real = grid ? tookProfitForReal(l, grid.last, klines, side) : null;
        if (real === null) { report.skipped++; continue; }
        if (real) { report.legit++; continue; }

        const o = owner.get(l.walletId);
        const item: AuditItem = {
          id: l.id, email: o?.email ?? '?', walletId: l.walletId, strategyName: l.strategyName, symbol, side,
          entryTime: l.entryTime.getTime(), exitTime: l.exitTime.getTime(), exitPrice: l.exitPrice,
          netUsdt: recordedNet(l), status: 'uncertain',
        };
        report.items.push(item);
        const cfg = trades.get(`${o?.userId}|${l.strategyName}`);
        const why = configMismatch(l, cfg, grid!.spacing);
        if (why) { item.note = why; continue; }
        const funding = await binance.getFundingRateHistory(symbol, l.entryTime.getTime() - 8 * H, true);
        const sim = await simulateEntryAt(
          klines.filter(k => k.openTime >= l.entryTime.getTime() - 2 * H), l.entryTime.getTime(), l.entryPrice,
          { ...cfg!, entryAmountUsdt: l.entryAmountUsdt }, '1h', side, symbol, funding);
        if (!sim || sim.fundingMissing) { item.note = '다시 계산할 데이터 부족'; continue; }
        if (sim.exitReason === 'timeout' && sim.exitTime >= klines[klines.length - 1].openTime) { item.status = 'open'; item.note = '다시 계산하면 아직 보유 중'; continue; }
        item.status = 'fixable';
        item.fix = { exitTime: sim.exitTime, exitPrice: sim.exitPrice, exitReason: sim.exitReason, netUsdt: simNet(sim, hasSlip(l)), sim };
      }
    } catch (e: any) {
      report.skipped += list.length;
      console.warn(`[paper-audit] ${symbol} 확인 실패: ${e.message}`);
    }
    if (running) running.done++;
  }
  report.items.sort((a, b) => b.entryTime - a.entryTime);
  return report;
}

/** 마지막 점검 목록의 보정 대상만 적용. 점검 후 기록이 바뀌었거나 이미 보정된 거래는 건너뜀 */
export async function applyAudit(reportAt: number): Promise<{ fixed: number; skipped: number; deltaUsdt: number }> {
  if (running) throw new Error('점검이 진행 중입니다');
  if (!last || last.at !== reportAt) throw new Error('점검 목록이 바뀌었습니다 — 다시 점검한 뒤 적용하세요');
  let fixed = 0, skipped = 0, deltaUsdt = 0;
  for (const it of last.items) {
    if (it.status !== 'fixable' || !it.fix) continue;
    const s = it.fix.sim;
    const ok = await prisma.$transaction(async tx => {
      const l = await tx.paperTradeLog.findUnique({ where: { id: it.id } });
      if (!l || l.correctedFrom !== null || l.exitPrice !== it.exitPrice) return false;
      const slip = hasSlip(l), delta = simNet(s, slip) - recordedNet(l);
      const { exitTime, exitPrice, exitReason, pnlPct, pnlUsdt, gridsFilled, avgEntryPrice, totalEntryUsdt, fundingFee, commission, slippage, feesSynced, feesEstimated } = l;
      await tx.paperTradeLog.update({
        where: { id: l.id },
        data: {
          exitTime: new Date(s.exitTime), exitPrice: s.exitPrice, exitReason: s.exitReason, pnlPct: s.pnlPct, pnlUsdt: s.pnlUsdt,
          gridsFilled: s.gridsFilled, avgEntryPrice: s.avgEntryPrice, totalEntryUsdt: l.entryAmountUsdt * (1 + s.gridsFilled),
          fundingFee: s.fundingUsdt, commission: s.commissionUsdt, slippage: slip ? s.slippageUsdt : 0, feesSynced: true, feesEstimated: true,
          correctedFrom: { exitTime: exitTime.toISOString(), exitPrice, exitReason, pnlPct, pnlUsdt, gridsFilled, avgEntryPrice, totalEntryUsdt, fundingFee, commission, slippage, feesSynced, feesEstimated },
        },
      });
      await tx.paperWallet.update({ where: { id: l.walletId }, data: { balance: { increment: delta } } });
      deltaUsdt += delta;
      return true;
    });
    if (ok) fixed++; else skipped++;
  }
  console.log(`[paper-audit] 허위 익절 보정 ${fixed}건, 건너뜀 ${skipped}건, 잔고 합계 변화 $${deltaUsdt.toFixed(2)}`);
  last = null;   // 같은 목록을 두 번 적용하지 않도록
  return { fixed, skipped, deltaUsdt };
}
