import { binance, estimateLiquidationPrice } from './binance';
import { scanMarket } from './scanner';
import { checkMlFilter } from './ml/filter';
import { tpSlEffectiveFrom } from './paperTpSl';
import { checkFundingNow, shouldLogFundingBlock, fmtFundingCost } from './fundingFilter';
import { slotsFull, shouldLogSlotsFull } from './entrySlots';
import { openPaperPosition, closePaperPosition, getOrCreateWallet, isPaperEntryEligible } from './paperWallet';
import { computeIndicators } from './indicator';
import { calcPdfStopLoss, calcTakeProfitPrice, capSlWithLiquidation, updateAvgEntryOnFill } from './gridUtils';
import { StrategyConfig, StrategyConditions, TradeConfig, Side } from '../types';
import prisma from '../lib/prisma';

const SCAN_INTERVAL_MS = 60_000;

// ── 타입 ──────────────────────────────────────────────────────

type LogType = 'info' | 'signal' | 'close' | 'error';
interface LogEntry { time: number; message: string; type: LogType }

interface ScannerState {
  interval: NodeJS.Timeout;
  log: LogEntry[];
}

// ── per-user 스캐너 Map ───────────────────────────────────────

const scanners = new Map<string, ScannerState>();

function getLog(userId: string): LogEntry[] {
  return scanners.get(userId)?.log ?? [];
}

function addLog(userId: string, message: string, type: LogType = 'info') {
  const state = scanners.get(userId);
  if (!state) return;
  state.log.unshift({ time: Date.now(), message, type });
  if (state.log.length > 100) state.log.pop();
  console.log(`[Scanner:${userId.slice(0, 6)}] ${message}`);
}

// ── BTC 도미넌스 캐시 (전역, 5분) ────────────────────────────

let cachedDom = 50;
let domFetchedAt = 0;

async function getBtcDominance(): Promise<number> {
  if (Date.now() - domFetchedAt < 5 * 60_000) return cachedDom;
  try {
    const { default: axios } = await import('axios');
    const { data } = await axios.get('https://api.coingecko.com/api/v3/global', { timeout: 8000 });
    cachedDom = data.data?.market_cap_percentage?.btc ?? 50;
    domFetchedAt = Date.now();
  } catch { /* 캐시 유지 */ }
  return cachedDom;
}

// ── 전략 로드 (DB) ────────────────────────────────────────────

async function loadStrategies(userId: string): Promise<StrategyConfig[]> {
  const rows = await prisma.strategy.findMany({ where: { userId, enabled: true } });
  return rows.map(r => ({
    id:         r.id,
    name:       r.name,
    enabled:    r.enabled,
    side:       (r.side as Side) ?? 'SHORT',
    coins:      r.coins as string[],
    conditions: r.conditions as unknown as StrategyConditions,
    trade:      r.trade as unknown as TradeConfig,
    createdAt:  r.createdAt.getTime(),
    mlFilter:   r.mlFilter
  }));
}

// ── RSI 조회 헬퍼 (기본 1h, getFuturesKlines 캐시 공유) ────────

async function fetchRsi14(symbol: string, interval: string = '1h'): Promise<number | null> {
  try {
    const klines = await binance.getFuturesKlines(symbol, interval, 60);
    if (klines.length < 20) return null;
    return computeIndicators(klines, interval).rsi14;
  } catch {
    return null;
  }
}

// ── 스캔 사이클 ───────────────────────────────────────────────

async function runScanCycle(userId: string, broadcast: (data: unknown) => void) {
  // 1. 오픈 포지션 TP/SL/타임아웃 체크
  const [wallet, strategies] = await Promise.all([
    getOrCreateWallet(userId),
    loadStrategies(userId)
  ]);

  // 전략명 → trade 설정 맵 (rsiExitThreshold, gridRsiSkipThreshold, 그리드 체결 후 TP/SL 재계산에 사용)
  const strategyTradeMap = new Map<string, TradeConfig>(
    strategies.map(s => [s.name, s.trade])
  );

  if (wallet.openPositions.length > 0) {
    try {
      // 현물 lastPrice가 아니라 선물 markPrice 기준 — Binance 실거래 트리거/표시 가격과 일치시키고
      // 현물에 상장 안 된 선물 전용 코인도 정확히 매칭하기 위함
      const indices  = await binance.getFuturesPremiumIndex() as any[];
      const priceMap = new Map<string, number>(indices.map((m: any) => [m.symbol, parseFloat(m.markPrice)]));

      // 심볼별로 포지션 오픈 시각부터 현재까지의 1h 캔들 미리 조회 (SL/TP 누락 감지용)
      const klinesBySymbol = new Map<string, Awaited<ReturnType<typeof binance.getKlines>>>();
      for (const sym of new Set(wallet.openPositions.map(p => p.symbol))) {
        const oldestMs = Math.min(
          ...wallet.openPositions.filter(p => p.symbol === sym).map(p => p.openedAt.getTime())
        );
        try {
          // 선물 전용 상장 코인은 스팟 캔들이 없어 소급 감지가 통째로 비었던 문제 — 선물 캔들로 통일
          klinesBySymbol.set(sym, await binance.getFuturesKlinesSince(sym, '1h', oldestMs));
        } catch { klinesBySymbol.set(sym, []); }
      }

      for (const pos of wallet.openPositions) {
        const price = priceMap.get(pos.symbol);
        if (!price) continue;

        const posSide = (pos.side as Side) ?? 'SHORT';

        // 이 포지션 오픈 이후 캔들만 필터
        const posKlines = (klinesBySymbol.get(pos.symbol) ?? [])
          .filter(k => k.openTime >= pos.openedAt.getTime());

        let exitReason: 'takeProfit' | 'stopLoss' | 'timeout' | 'signalReversal' | 'rsiOverheat' | null = null;
        let exitPrice = price;

        // ── 그리드 추가진입 체크 (RSI 과열 시 그리드 포기 + 즉시 전체 청산) ──
        const gridPrices = Array.isArray(pos.gridPrices) ? (pos.gridPrices as number[]) : [];
        const currentGridsFilled = pos.gridsFilled;
        // 그리드 체결로 TP/SL이 바뀌면 소급 감지(아래)에 반영할 "현재 TP/SL이 유효해진 시점" 계산에 사용
        let effectiveGridsFilled = currentGridsFilled;

        if (gridPrices.length > 0 && currentGridsFilled < gridPrices.length) {
          let gridsToFill = 0;
          for (let gi = currentGridsFilled; gi < gridPrices.length; gi++) {
            const gp = gridPrices[gi];
            // 숏: 현재가/캔들 HIGH가 그리드 가격 이상 / 롱: 현재가/캔들 LOW가 그리드 가격 이하
            const reached = posSide === 'SHORT'
              ? (price >= gp || posKlines.some(k => k.high >= gp))
              : (price <= gp || posKlines.some(k => k.low <= gp));
            if (reached) gridsToFill++;
            else break;
          }

          if (gridsToFill > 0) {
            // 숏: 1100%/500%급 급등처럼 그리드를 계속 태우면 크게 잃는 상황 방지 (RSI 과열 이상 시 포기)
            // 롱: 반대로 급락이 계속되는 상황 방지 (RSI 과매도 이하 시 포기)
            const gridSkipThreshold = strategyTradeMap.get(pos.strategyName)?.gridRsiSkipThreshold ?? null;
            let overheatRsi: number | null = null;
            if (gridSkipThreshold !== null) {
              const rsi14 = await fetchRsi14(pos.symbol, '30m');
              const triggered = rsi14 !== null && (posSide === 'SHORT' ? rsi14 >= gridSkipThreshold : rsi14 <= gridSkipThreshold);
              if (triggered) overheatRsi = rsi14;
            }

            if (overheatRsi !== null) {
              exitReason = 'rsiOverheat';
              exitPrice  = price;
              const label = posSide === 'SHORT' ? '과열' : '패닉(과매도)';
              addLog(userId, `🔥 RSI ${label}(${overheatRsi.toFixed(1)}) 감지 ${pos.symbol} — 그리드 포기 + 즉시 전체청산`, 'info');
            } else {
              const freshWallet = await getOrCreateWallet(userId);
              const cost = pos.entryAmountUsdt * gridsToFill;
              if (freshWallet.balance >= cost) {
                let newAvgEntry = pos.avgEntryPrice > 0 ? pos.avgEntryPrice : pos.entryPrice;
                let newTotalUsdt = pos.totalEntryUsdt > 0 ? pos.totalEntryUsdt : pos.entryAmountUsdt;
                // 체결 이력에 그리드 체결 추가 (청산 후 펀딩비 계산용)
                // (배포 전에 연 포지션은 이력이 비어 있음: 첫 그리드면 최초 진입을 채워 넣고, 이미 그리드가 있었으면
                //  이력을 남기지 않아 청산 후 캔들 추정으로 계산되게 함)
                let fills: { time: number; qty: number }[] | null = [...((Array.isArray(pos.fills) ? pos.fills : []) as { time: number; qty: number }[])];
                if (fills.length === 0) {
                  fills = currentGridsFilled === 0
                    ? [{ time: pos.openedAt.getTime(), qty: pos.entryAmountUsdt * pos.leverage / pos.entryPrice }]
                    : null;
                }

                for (let i = 0; i < gridsToFill; i++) {
                  const gp = gridPrices[currentGridsFilled + i];
                  fills?.push({ time: Date.now(), qty: pos.entryAmountUsdt * pos.leverage / gp });
                  // 레벨마다 증거금은 같아도 체결가가 다르면 실제 매수 수량이 달라 단순 산술평균은
                  // 바이낸스 실제 평균단가와 어긋남 — 수량가중(조화평균) 방식으로 갱신
                  const updated = updateAvgEntryOnFill(newAvgEntry, newTotalUsdt, gp, pos.entryAmountUsdt);
                  newAvgEntry  = updated.avgEntry;
                  newTotalUsdt = updated.totalUsdt;
                }

                const newGridsFilled = currentGridsFilled + gridsToFill;

                // 그리드 체결로 평균단가가 올라간 만큼 TP/SL도 재계산 (실거래와 동일 로직)
                // — 안 하면 SL이 최초 진입가 기준 캡에 고정돼 남은 그리드가 그 캡보다 먼 가격에
                //   있을 경우 절대 채워질 수 없는 문제가 생김
                let newTpPrice = pos.takeProfitPrice;
                let newSlPrice = pos.stopLossPrice;
                const tradeCfg = strategyTradeMap.get(pos.strategyName);
                if (tradeCfg) {
                  const remainingLevels = gridPrices.length - newGridsFilled;
                  newTpPrice = calcTakeProfitPrice(newAvgEntry, tradeCfg.takeProfitPct, posSide);
                  newSlPrice = calcPdfStopLoss(newAvgEntry, pos.leverage, remainingLevels, tradeCfg.gridSpacing, posSide, newGridsFilled + 1);

                  // 그리드 체결로 마진/평균단가가 바뀌었으니 추정 청산가도 새로 조회해 안전 캡 재적용 (실거래와 동일 로직)
                  const newQty = newTotalUsdt * pos.leverage / newAvgEntry;
                  const liqPrice = (await estimateLiquidationPrice(pos.symbol, newTotalUsdt, newQty, newAvgEntry, posSide)) ?? 0;
                  newSlPrice = capSlWithLiquidation(newSlPrice, newAvgEntry, liqPrice, tradeCfg.liquidationSafetyPct ?? 99, posSide);
                }

                await prisma.$transaction([
                  prisma.paperWallet.update({
                    where: { id: freshWallet.id },
                    data:  { balance: freshWallet.balance - cost }
                  }),
                  prisma.paperPosition.update({
                    where: { id: pos.id },
                    data:  {
                      gridsFilled: newGridsFilled, avgEntryPrice: newAvgEntry, totalEntryUsdt: newTotalUsdt,
                      takeProfitPrice: newTpPrice, stopLossPrice: newSlPrice, ...(fills ? { fills: fills as any } : {})
                    }
                  })
                ]);

                addLog(userId,
                  `📈 [그리드] ${pos.symbol} ${newGridsFilled}차 추가진입 | 평균진입가: $${newAvgEntry.toPrecision(5)} | TP $${newTpPrice.toPrecision(4)} | SL $${newSlPrice.toPrecision(4)}`,
                  'signal'
                );
                broadcast({ type: 'paper_grid_fill', data: { symbol: pos.symbol, gridsFilled: newGridsFilled, avgEntryPrice: newAvgEntry, takeProfitPrice: newTpPrice, stopLossPrice: newSlPrice } });

                // 이번 사이클의 아래 TP/SL 체크에도 갱신된 값을 바로 반영
                pos.takeProfitPrice = newTpPrice;
                pos.stopLossPrice   = newSlPrice;
                effectiveGridsFilled = newGridsFilled;
              }
            }
          }
        }

        // ── TP / SL / 타임아웃 체크 ──────────────────────────────
        if (!exitReason && Date.now() >= pos.expiresAt.getTime()) {
          exitReason = 'timeout';
        }

        if (!exitReason) {
          if (posSide === 'SHORT') {
            if      (price <= pos.takeProfitPrice) { exitReason = 'takeProfit'; exitPrice = pos.takeProfitPrice; }
            else if (price >= pos.stopLossPrice)   { exitReason = 'stopLoss';   exitPrice = pos.stopLossPrice;   }
          } else {
            if      (price >= pos.takeProfitPrice) { exitReason = 'takeProfit'; exitPrice = pos.takeProfitPrice; }
            else if (price <= pos.stopLossPrice)   { exitReason = 'stopLoss';   exitPrice = pos.stopLossPrice;   }
          }
        }

        // 60초 폴링 사이에 놓친 SL/TP: 캔들 HIGH/LOW로 소급 감지. 그리드 체결 전 캔들을 지금의 TP/SL과 비교하면
        // 허위 익절이 생기므로, 마지막 체결 이후 캔들만 검사 (paperTpSl.ts)
        if (!exitReason) {
          const recorded = (Array.isArray(pos.fills) ? pos.fills : []) as { time: number; qty: number }[];
          const from = tpSlEffectiveFrom({
            openedAt: pos.openedAt.getTime(), gridsFilled: effectiveGridsFilled,
            lastGridPrice: gridPrices[effectiveGridsFilled - 1] ?? null,
            // 이번 사이클에 체결됐으면 지금, 아니면 기록된 마지막 체결 시각 (이력이 온전할 때만)
            lastFillTime: effectiveGridsFilled > currentGridsFilled ? Date.now()
              : recorded.length === effectiveGridsFilled + 1 ? recorded[recorded.length - 1].time : null,
            klines: posKlines, side: posSide, now: Date.now(),
          });
          const tpSlKlines = posKlines.filter(k => k.openTime >= from);
          for (const k of tpSlKlines) {
            if (posSide === 'SHORT') {
              if (k.high >= pos.stopLossPrice)   { exitReason = 'stopLoss';   exitPrice = pos.stopLossPrice;   break; }
              if (k.low  <= pos.takeProfitPrice) { exitReason = 'takeProfit'; exitPrice = pos.takeProfitPrice; break; }
            } else {
              if (k.low  <= pos.stopLossPrice)   { exitReason = 'stopLoss';   exitPrice = pos.stopLossPrice;   break; }
              if (k.high >= pos.takeProfitPrice) { exitReason = 'takeProfit'; exitPrice = pos.takeProfitPrice; break; }
            }
          }
        }

        // RSI 반전 신호: 숏은 rsiExitThreshold 미만(과매수→정상화)이면, 롱은 초과(과매도→정상화)면 조기 청산
        const rsiThreshold = strategyTradeMap.get(pos.strategyName)?.rsiExitThreshold ?? null;
        if (!exitReason && rsiThreshold !== null) {
          const rsi14 = await fetchRsi14(pos.symbol);
          const reversed = rsi14 !== null && (posSide === 'SHORT' ? rsi14 < rsiThreshold : rsi14 > rsiThreshold);
          if (reversed) {
            exitReason = 'signalReversal';
            exitPrice  = price;
          }
        }

        if (exitReason) {
          const log = await closePaperPosition(userId, pos.id, exitPrice, exitReason as any);
          if (log) {
            const emoji = exitReason === 'takeProfit' ? '✅' : exitReason === 'stopLoss' ? '❌'
              : exitReason === 'signalReversal' ? '🔄' : exitReason === 'rsiOverheat' ? '🔥' : '⏰';
            addLog(userId,
              `${emoji} [청산] ${pos.symbol} (${exitReason}) ${log.pnlPct >= 0 ? '+' : ''}${log.pnlPct.toFixed(2)}% | $${log.pnlUsdt.toFixed(2)}`,
              'close'
            );
            broadcast({ type: 'paper_close', data: log });
          }
        }
      }
    } catch (e: any) {
      addLog(userId, `포지션 체크 오류: ${e.message}`, 'error');
    }
  }

  // 2. 활성 전략으로 신호 스캔 → 신규 진입 (위에서 이미 로드됨)
  if (strategies.length === 0) {
    addLog(userId, '활성 전략 없음');
    broadcast({ type: 'paper_scan', data: { signals: [], message: '활성 전략 없음' } });
    return;
  }

  const btcDom = await getBtcDominance();

  for (const strategy of strategies) {
    try {
      const signals     = await scanMarket(strategy.conditions, strategy.side, btcDom);
      const fullSignals = signals.filter(s => s.signalScore >= 100);

      addLog(userId, `전략 "${strategy.name}"(${strategy.side}): 후보 ${signals.length}개, 충족 ${fullSignals.length}개`);

      for (const signal of fullSignals) {
        // 동시 보유 최대 개수 (전략에 설정했을 때만) — 자리가 없으면 남은 신호는 이번 스캔에서 건너뜀
        const full = await slotsFull('paper', userId, strategy.name, strategy.trade);
        if (full) {
          if (shouldLogSlotsFull('paper', userId, strategy.name)) {
            addLog(userId, `✋ [동시 보유 제한] "${strategy.name}" ${full.open}/${full.max}개 보유 중 — 자리가 날 때까지 신규 진입 안 함`, 'info');
          }
          break;
        }
        // AI 진입 필터 (전략에 켜져 있을 때만) — 판정 실패 시 필터 없이 원래 전략대로 진입
        // 펀딩 비용 필터 (전략에 설정했을 때만) — 하루 펀딩 비용이 상한보다 크면 진입 안 함. 조회 실패 시 막지 않음
        const fc = await checkFundingNow(strategy.conditions, strategy.side, signal.symbol);
        if (fc.blocked) {
          if (fc.cost && shouldLogFundingBlock(`${userId}:${strategy.id}:${signal.symbol}`)) {
            addLog(userId, `💸 [펀딩 필터] ${signal.symbol} ${fmtFundingCost(fc.cost)} > 기준 ${strategy.conditions.maxFundingCostPerDay}% — 진입 안 함 (1시간마다 다시 확인)`, 'info');
          }
          continue;
        }
        // 이미 보유 중·쿨다운 등으로 어차피 진입 안 할 신호는 AI 판정 생략 (판정 기록 중복 방지)
        const eligible = await isPaperEntryEligible(userId, signal.symbol, strategy.trade, strategy.side);
        const ml = !eligible ? null : await checkMlFilter(strategy, signal.symbol, 'paper', { userId, price: signal.price }).catch((e: any) => {
          addLog(userId, `🤖 AI 필터 판정 실패 ${signal.symbol} — 필터 없이 진행: ${e.message}`, 'error');
          return null;
        });
        if (ml && !ml.pass) {
          if (ml.fresh) addLog(userId, `🤖 [AI 차단] ${signal.symbol} AI 점수 ${(ml.prob * 100).toFixed(0)}% < 기준 ${(ml.threshold * 100).toFixed(0)}% (24시간 동안 재판정 안 함)`, 'info');
          continue;
        }
        if (ml?.fresh) addLog(userId, `🤖 [AI 통과] ${signal.symbol} AI 점수 ${(ml.prob * 100).toFixed(0)}% ≥ 기준 ${(ml.threshold * 100).toFixed(0)}%`, 'info');
        const pos = await openPaperPosition(userId, signal.symbol, signal.price, strategy.trade, strategy.name, strategy.side);
        if (pos) {
          addLog(userId,
            `📈 [진입] ${signal.symbol} @ $${signal.price.toPrecision(5)} | TP $${pos.takeProfitPrice.toPrecision(4)} | SL $${pos.stopLossPrice.toPrecision(4)}`,
            'signal'
          );
          broadcast({ type: 'paper_signal', data: { position: pos, signal } });
        }
      }

      broadcast({ type: 'paper_scan', data: { signals: fullSignals, scannedAt: Date.now() } });
    } catch (e: any) {
      addLog(userId, `전략 "${strategy.name}" 스캔 오류: ${e.message}`, 'error');
    }
  }
}

// ── 공개 API ─────────────────────────────────────────────────

export function isPaperRunning(userId: string) {
  return scanners.has(userId);
}

export function getRunningUserIds(): string[] {
  return Array.from(scanners.keys());
}

export function getPaperLog(userId: string) {
  return getLog(userId);
}

export function startPaperScanner(userId: string, broadcast: (data: unknown) => void) {
  if (scanners.has(userId)) return;

  const state: ScannerState = {
    log: [],
    interval: setInterval(
      () => runScanCycle(userId, broadcast).catch(e => addLog(userId, `스캔 오류: ${e.message}`, 'error')),
      SCAN_INTERVAL_MS
    )
  };
  scanners.set(userId, state);
  prisma.user.update({ where: { id: userId }, data: { scannerActive: true } }).catch(() => {});

  addLog(userId, '🚀 가상 스캐너 시작 (1분 간격)', 'info');
  runScanCycle(userId, broadcast).catch(e => addLog(userId, `초기 스캔 오류: ${e.message}`, 'error'));
}

export function stopPaperScanner(userId: string) {
  const state = scanners.get(userId);
  if (!state) return;
  clearInterval(state.interval);
  scanners.delete(userId);
  prisma.user.update({ where: { id: userId }, data: { scannerActive: false } }).catch(() => {});
  console.log(`[Scanner:${userId.slice(0, 6)}] 중지됨`);
}

export async function restoreScanners() {
  try {
    const activeUsers = await prisma.user.findMany({ where: { scannerActive: true }, select: { id: true } });
    if (activeUsers.length === 0) return;
    console.log(`[Scanner] 서버 재시작 후 ${activeUsers.length}개 스캐너 복원 중...`);
    for (const { id } of activeUsers) {
      startPaperScanner(id, () => {});
      console.log(`[Scanner] 복원: ${id.slice(0, 6)}`);
    }
  } catch (e: any) {
    console.error(`[Scanner] 복원 실패: ${e.message}`);
  }
}
