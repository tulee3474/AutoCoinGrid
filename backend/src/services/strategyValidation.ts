import crypto from 'crypto';
import { binance, runInForeground } from './binance';
import { runBacktest, computePnlStats, computeUsdStats } from './backtest';
import { selectTopVolume } from './candidateFilter';
import { StrategyConditions, TradeConfig, Kline, Side } from '../types';

// ── 전략 성과 검증 (전체 알트코인 백테스트) ─────────────────────────
// 바이낸스 요청 한도 안에서 받느라 몇 분씩 걸려, 요청 하나로 끝까지 기다리면 시간 제한에 걸려 끊긴다
// → 서버 작업으로 돌리고 화면은 진행률을 조회 (routes/backtest.ts)

export interface ValidateParams { conditions: StrategyConditions; trade: TradeConfig; side: Side }
export interface ValidateJob {
  id: string; key: string;
  status: 'running' | 'done' | 'error';
  done: number; total: number;       // 코인 수
  startedAt: number; finishedAt?: number;
  result?: unknown; error?: string;
}

const MAX_RUNNING = 3;
const KEEP_MS = 30 * 60_000;         // 끝난 결과 보관 시간
const jobs = new Map<string, ValidateJob>();
export const getValidateJob = (id: string): ValidateJob | null => jobs.get(id) ?? null;

/** 검증 시작 (바로 반환). 같은 설정이 이미 돌고 있으면 그 작업을 이어서 봄 */
export function startValidation(p: ValidateParams): ValidateJob {
  const now = Date.now();
  for (const [id, j] of jobs) if (j.finishedAt && now - j.finishedAt > KEEP_MS) jobs.delete(id);
  const key = crypto.createHash('sha1').update(JSON.stringify([p.conditions, p.trade, p.side])).digest('hex');
  const running = [...jobs.values()].filter(j => j.status === 'running');
  const same = running.find(j => j.key === key);
  if (same) return same;
  if (running.length >= MAX_RUNNING) throw new Error('다른 검증이 여러 개 진행 중입니다 — 잠시 뒤 다시 시도하세요');

  const job: ValidateJob = { id: crypto.randomUUID(), key, status: 'running', done: 0, total: 0, startedAt: now };
  jobs.set(job.id, job);
  runInForeground(() => validateAllCoins(p, (done, total) => { job.done = done; job.total = total; }))
    .then(result => { job.result = result; job.status = 'done'; })
    .catch(e => { job.error = e?.message ?? String(e); job.status = 'error'; console.error('[validate] 실패', job.error); })
    .finally(() => { job.finishedAt = Date.now(); });
  return job;
}

// 안전한 병렬 처리 헬퍼: 최대 concurrency 개 동시 실행
async function batchSettled<T>(
  items: string[],
  fn: (item: string) => Promise<T>,
  concurrency = 40,
  delayMs = 300
): Promise<T[]> {
  const results: T[] = [];
  for (let i = 0; i < items.length; i += concurrency) {
    const batch = items.slice(i, i + concurrency);
    const settled = await Promise.allSettled(batch.map(fn));
    results.push(
      ...settled
        .filter(r => r.status === 'fulfilled')
        .map(r => (r as PromiseFulfilledResult<T>).value)
    );
    if (i + concurrency < items.length) {
      await new Promise(r => setTimeout(r, delayMs));
    }
  }
  return results;
}

// btcKlinesFull(끝 시점이 대상 코인과 동일하다고 가정)을 대상 코인의 klines 길이에 맞춰 뒤에서부터
// 잘라 정렬 — 대상 코인이 BTC보다 늦게 상장돼 캔들 수가 적은 경우를 위함
export function alignBtcKlines(btcKlinesFull: Kline[] | undefined, targetLength: number): Kline[] | undefined {
  if (!btcKlinesFull) return undefined;
  return btcKlinesFull.length >= targetLength
    ? btcKlinesFull.slice(btcKlinesFull.length - targetLength)
    : btcKlinesFull;
}

async function validateAllCoins({ conditions, trade, side }: ValidateParams, onProgress: (done: number, total: number) => void) {
  const interval = conditions.rsi?.timeframe || '1h';

  // 제외할 코인 (스테이블, 래핑, 메이저)
  const EXCLUDE = new Set([
    'BTCUSDT', 'ETHUSDT', 'USDCUSDT', 'BUSDUSDT', 'TUSDUSDT',
    'FDUSDUSDT', 'USDTUSDT', 'DAIUSDT', 'WBTCUSDT', 'BTCBUSDT',
    'WBETHUSDT', 'LDOUSDT'
  ]);

  // 전체 USDT 페어 조회 — 선물 전용 상장 코인(스캐너/실거래 대상)도 포함되도록 선물 API 사용
  const [tickers, onboardDates] = await Promise.all([
    binance.getFutures24hrTickers(),
    binance.getFuturesOnboardDates()
  ]);
  const minListingMs = conditions.minListingDays ? conditions.minListingDays * 86_400_000 : 0;
  // 스캐너와 동일하게 거래량 상위 N%만 — 스캐너가 실제로 보는 코인 풀과 맞춰야 승률 통계가 실거래와 일치
  const allAlt = selectTopVolume(
    (tickers as any[]).filter(t => {
      if (!t.symbol.endsWith('USDT') || EXCLUDE.has(t.symbol)) return false;
      if (parseFloat(t.quoteVolume) <= 200_000) return false;   // 최소 유동성 (하루 $200K 이상)
      // 실제 스캐너와 동일하게 상장 초기 코인 제외 — 반영 안 하면 승률 통계가 실거래와 어긋남
      if (minListingMs > 0) {
        const onboardDate = onboardDates.get(t.symbol);
        if (onboardDate && Date.now() - onboardDate < minListingMs) return false;
      }
      return true;
    }),
    conditions.candidateTopPct
  ).map(t => t.symbol);

  // BTC 변동률 필터가 설정돼 있으면 심볼당 한 번씩 다시 받을 필요 없이 여기서 한 번만 조회 —
  // 코인별로는 klines 길이에 맞춰 뒤에서부터 잘라 정렬해서 씀 (상장일이 BTC보다 늦은 코인 대응)
  const btcKlinesFull = conditions.btcChangeFilter
    ? await binance.getFuturesKlines('BTCUSDT', interval, 1500).catch(() => undefined)
    : undefined;

  // 배치 처리 (40개씩, Binance rate limit 보호)
  // interval에 따라 1500캔들이 커버하는 기간이 자동으로 달라짐
  // 1h=62일, 4h=250일, 1d=약 4년
  // 캔들 조회는 weight 예산(getFuturesKlinesPaced) 안에서만 — 예전엔 40개씩 몰아 받다가 분당 한도를
  // 넘어 429가 나면 남은 코인이 조용히 빠져서, 같은 전략도 실행할 때마다 표본이 달라져 EV가 크게 흔들렸음.
  // 이제는 한도에 닿으면 기다렸다 받고, 그래도 실패한 코인 수는 응답(coinsFailed)으로 알려줌
  const failedSymbols: string[] = [];
  onProgress(0, allAlt.length);
  let done = 0;
  const allResults = await batchSettled(
    allAlt,
    async (symbol) => {
      try {
        const klines = await binance.getFuturesKlinesPaced(symbol, interval, 1500);
        const btcKlines = alignBtcKlines(btcKlinesFull, klines.length);
        return await runBacktest(klines, { conditions, trade, interval, side, btcKlines, fundingWait: true }, symbol);
      } catch (e) {
        failedSymbols.push(symbol);
        throw e;
      } finally {
        onProgress(++done, allAlt.length);
      }
    },
    10,
    0
  );
  if (failedSymbols.length > 0) {
    console.warn(`[validate] 캔들 조회 실패로 제외된 코인 ${failedSymbols.length}개: ${failedSymbols.slice(0, 20).join(', ')}`);
  }

  const validResults = allResults.filter(r => r.totalTrades > 0);

  if (validResults.length === 0) {
    return {
      totalSignals: 0, wins: 0, winRate: 0,
      expectedValuePct: 0, avgProfitPct: 0, avgLossPct: 0,
      coinsAnalyzed: allAlt.length, coinsWithSignal: 0, coinsFailed: failedSymbols.length,
      interval, perCoin: [],
      recentTotalSignals: 0, recentWins: 0,
      message: '조건을 충족한 신호가 없습니다. 조건 범위를 넓혀보세요.'
    };
  }

  const recentCutoff = Date.now() - 62 * 24 * 60 * 60 * 1000;
  const allTrades  = validResults.flatMap(r => r.trades);
  const winTrades  = allTrades.filter(t => t.pnlPct > 0);
  const lossTrades = allTrades.filter(t => t.pnlPct <= 0);
  const totalSignals  = allTrades.length;
  const wins          = winTrades.length;
  const winRate       = totalSignals > 0 ? wins / totalSignals : 0;
  const avgProfitPct  = winTrades.length  > 0 ? winTrades.reduce((s, t)  => s + t.pnlPct, 0) / winTrades.length  : 0;
  const avgLossPct    = lossTrades.length > 0 ? Math.abs(lossTrades.reduce((s, t) => s + t.pnlPct, 0) / lossTrades.length) : 0;
  const expectedValuePct = winRate * avgProfitPct - (1 - winRate) * avgLossPct;

  const recentAllTrades  = allTrades.filter(t => t.entryTime >= recentCutoff);
  const recentWinTrades  = recentAllTrades.filter(t => t.pnlPct > 0);
  const recentLossTrades = recentAllTrades.filter(t => t.pnlPct <= 0);
  const recentTotalSignals   = recentAllTrades.length;
  const recentWins           = recentWinTrades.length;
  const recentWinRate        = recentTotalSignals > 0 ? recentWins / recentTotalSignals : 0;
  const recentAvgProfitPct   = recentWinTrades.length  > 0 ? recentWinTrades.reduce((s, t)  => s + t.pnlPct, 0) / recentWinTrades.length  : 0;
  const recentAvgLossPct     = recentLossTrades.length > 0 ? Math.abs(recentLossTrades.reduce((s, t) => s + t.pnlPct, 0) / recentLossTrades.length) : 0;
  const recentExpectedValuePct = recentWinRate * recentAvgProfitPct - (1 - recentWinRate) * recentAvgLossPct;

  // 순손익(펀딩피·수수료 반영) 기준 — 위 값들은 가격 기준(기존과 동일)
  const net       = computePnlStats(allTrades.map(t => t.netPnlPct));
  const recentNet = computePnlStats(recentAllTrades.map(t => t.netPnlPct));
  const marginOf  = (t: typeof allTrades[number]) => trade.entryAmountUsdt * (1 + t.gridsFilled);
  const fundedTrades = allTrades.filter(t => !t.fundingMissing);
  const avgOf = (xs: number[]) => xs.length > 0 ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
  const avgCommissionPct = avgOf(allTrades.map(t => t.commissionUsdt / marginOf(t) * 100));
  const avgSlippagePct   = avgOf(allTrades.map(t => t.slippageUsdt / marginOf(t) * 100));
  const avgFundingPct    = avgOf(fundedTrades.map(t => t.fundingUsdt / marginOf(t) * 100));

  return {
    totalSignals, wins, winRate,
    expectedValuePct, avgProfitPct, avgLossPct,
    coinsAnalyzed: allAlt.length,
    coinsFailed: failedSymbols.length,
    coinsWithSignal: validResults.length,
    interval,
    recentTotalSignals,
    recentWins,
    recentWinRate,
    recentAvgProfitPct,
    recentAvgLossPct,
    recentExpectedValuePct,
    net, recentNet,
    avgCommissionPct, avgSlippagePct, avgFundingPct,
    fundingMissingTrades: allTrades.length - fundedTrades.length,
    // 금액 기준 (거래당 평균 순손익 ÷ 진입금) — 그리드로 증거금이 커진 손절의 무게까지 반영
    usd:       computeUsdStats(allTrades.map(t => ({ netUsdt: t.netPnlUsdt, baseUsdt: trade.entryAmountUsdt }))),
    recentUsd: computeUsdStats(recentAllTrades.map(t => ({ netUsdt: t.netPnlUsdt, baseUsdt: trade.entryAmountUsdt }))),
    perCoin: validResults
      .map(r => {
        const recentTrades = r.trades.filter(t => t.entryTime >= recentCutoff);
        return {
          symbol: r.symbol,
          signals: r.totalTrades,
          wins: r.winningTrades,
          winRate: r.winRate,
          recentSignals: recentTrades.length,
          recentWins: recentTrades.filter(t => t.pnlPct > 0).length,
        };
      })
      .sort((a, b) => b.signals - a.signals)
      .slice(0, 15)
  };
}
