import { BinanceService, binance } from './binance';
import { scanMarket } from './scanner';
import { checkMlFilter } from './ml/filter';
import { checkFundingNow, shouldLogFundingBlock, fmtFundingCost } from './fundingFilter';
import { slotsFull, shouldLogSlotsFull, withEntrySlot } from './entrySlots';
import { computeIndicators } from './indicator';
import { StrategyConfig, StrategyConditions, TradeConfig, Side } from '../types';
import prisma from '../lib/prisma';
import { decrypt } from '../lib/crypto';
import { calcPdfStopLoss, calcPdfGridPrices, calcTakeProfitPrice, calcSimpleStopLoss, capSlWithLiquidation, truncateGridsToSafeZone, resolveReEntryCooldownHours, updateAvgEntryOnFill, dirSign } from './gridUtils';

const SCAN_INTERVAL_MS = 60_000;
const SYNC_INTERVAL_MS = 15_000;   // TP/SL 체결 감지 전용 빠른 인터벌

// ── 타입 ──────────────────────────────────────────────────────

type LogType = 'info' | 'signal' | 'close' | 'error';
interface LogEntry { time: number; message: string; type: LogType }

interface LiveUserState {
  interval:     NodeJS.Timeout | null;   // 60s: 신호 스캔 + sync
  syncInterval: NodeJS.Timeout | null;   // 15s: TP/SL 체결 동기화 전용
  isStopping: boolean;
  isSyncing:  boolean;                   // 동시 실행 방지 플래그
  log: LogEntry[];
}

// ── per-user 라이브 트레이더 Map ──────────────────────────────

const traders = new Map<string, LiveUserState>();

function ensureState(userId: string): LiveUserState {
  if (!traders.has(userId)) traders.set(userId, { interval: null, syncInterval: null, isStopping: false, isSyncing: false, log: [] });
  return traders.get(userId)!;
}

function addLog(userId: string, message: string, type: LogType = 'info') {
  const state = traders.get(userId);
  if (!state) return;
  state.log.unshift({ time: Date.now(), message, type });
  if (state.log.length > 100) state.log.pop();
  console.log(`[LiveTrader:${userId.slice(0, 6)}] ${message}`);
}

// ── BTC 도미넌스 캐시 (전역) ──────────────────────────────────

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

// ── 사용자 Binance 인스턴스 ───────────────────────────────────

async function getUserBinance(userId: string): Promise<BinanceService> {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user?.apiKey || !user?.apiSecret) throw new Error('Binance API 키가 등록되지 않았습니다');
  try {
    return new BinanceService(decrypt(user.apiKey), decrypt(user.apiSecret));
  } catch {
    throw new Error('API 키 복호화 실패 — 서버 암호화 키가 변경됐을 수 있습니다. 내 정보에서 API 키를 다시 입력해주세요.');
  }
}

// ── 그리드 실패 재시도 쿨다운 (마진 부족 등으로 실패 시 15초마다 재시도/로그 스팸 방지) ──

const GRID_RETRY_COOLDOWN_MS = 5 * 60_000;
const gridFailureCooldown = new Map<string, number>();  // `${userId}:${posId}` -> 마지막 실패 시각

// ── 헤지 모드 감지 헬퍼 ──────────────────────────────────────

const hedgeModeCache = new Map<string, boolean>();

async function getHedgeMode(userId: string, svc: BinanceService): Promise<boolean> {
  if (hedgeModeCache.has(userId)) return hedgeModeCache.get(userId)!;
  try {
    const hedgeMode = await svc.getDualSidePosition();
    hedgeModeCache.set(userId, hedgeMode);
    return hedgeMode;
  } catch {
    return false; // 조회 실패 시 단방향 모드로 가정
  }
}

// positionSide('SHORT'|'LONG')와 isHedge를 받아 시장가 청산 파라미터 생성
function closeOrderParams(
  symbol: string,
  posSide: 'SHORT' | 'LONG',
  quantity: string,
  isHedge: boolean
): Parameters<BinanceService['placeOrder']>[0] {
  return {
    symbol,
    side: posSide === 'SHORT' ? 'BUY' : 'SELL',
    type: 'MARKET',
    quantity,
    ...(isHedge ? { positionSide: posSide } : { reduceOnly: true })
  };
}

// 코인당 롱/숏 동시 보유(헤지모드)가 가능해져 symbol만으로는 어느 방향 포지션인지 특정 불가 —
// positionAmt 부호로 방향까지 맞춰 매칭. 원웨이 모드에서 반대 포지션이 없다면 부호는 side와 항상 일치.
function findBinancePosition(binancePositions: any[], symbol: string, side: Side): any | undefined {
  return binancePositions.find(p => {
    if (p.symbol !== symbol) return false;
    const amt = parseFloat(p.positionAmt);
    return side === 'SHORT' ? amt < 0 : amt > 0;
  });
}

// Binance Futures MARKET 주문의 avgPrice는 "0.00000"으로 반환되는 버그가 있어
// cumQuote/executedQty(실제 체결 누적값)를 우선 사용 — 둘 다 없을 때만 avgPrice/fallback 사용
function extractFillPrice(order: any, fallback: number): number {
  const qty      = parseFloat(order?.executedQty || '0');
  const cumQuote = parseFloat(order?.cumQuote || '0');
  if (qty > 0 && cumQuote > 0) return cumQuote / qty;
  return parseFloat(order?.avgPrice) || fallback;
}

// 우리 SL 계산식(calcPdfStopLoss의 ISOLATED 99% 캡)은 펀딩비/수수료/실제 유지증거금률을
// 반영하지 않는 단순 근사치라 실제 Binance 청산가보다 낙관적으로(더 멀게) 잡힐 수 있음 —
// 실제 청산가를 안전 캡으로 반영해 그보다 먼저(90% 지점) 우리 SL이 걸리도록 보정
// 알고 주문(TP/SL) 체결가 추출: algoOrder 응답의 actualPrice보다 실제 체결주문(actualOrderId)을
// 재조회한 cumQuote/executedQty 기반 값이 더 정확 — entry/일반청산과 동일한 정확도 기준 적용
async function extractAlgoExitPrice(
  binanceSvc: BinanceService,
  symbol: string,
  algoOrder: any,
  fallback: number
): Promise<number> {
  const actualOrderId = algoOrder?.actualOrderId;
  if (actualOrderId) {
    try {
      const order = await binanceSvc.getOrder(symbol, Number(actualOrderId));
      const precise = extractFillPrice(order, 0);
      if (precise > 0) return precise;
    } catch { /* 재조회 실패 시 actualPrice로 폴백 */ }
  }
  return parseFloat(algoOrder?.actualPrice) || fallback;
}

// MARKET 청산 주문은 응답 시점에 체결이 완전히 settle 안 됐을 수 있어(특히 저유동성 코인)
// 최대 5회(200ms 간격) 상태를 재조회한 뒤 실제 체결가를 계산
async function placeCloseOrderAndGetExitPrice(
  binanceSvc: BinanceService,
  symbol: string,
  posSide: 'SHORT' | 'LONG',
  quantity: string,
  isHedge: boolean,
  fallbackPrice: number
): Promise<number> {
  let order = await binanceSvc.placeOrder(closeOrderParams(symbol, posSide, quantity, isHedge));
  for (let i = 0; i < 5 && order.status !== 'FILLED'; i++) {
    await new Promise(r => setTimeout(r, 200));
    try { order = await binanceSvc.getOrder(symbol, order.orderId); } catch { break; }
  }
  return extractFillPrice(order, fallbackPrice);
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
    trade:      r.trade     as unknown as TradeConfig,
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

// 포지션의 strategyName 기준으로 trade 설정 조회 — 전략이 이후 비활성화/수정돼도
// 이미 열린 포지션의 안전장치(RSI 과열 그리드 포기, RSI 반전 익절 등)는 그대로 유지되도록 enabled 필터 없이 조회
async function getStrategyTrades(userId: string, strategyNames: string[]): Promise<Map<string, TradeConfig>> {
  if (strategyNames.length === 0) return new Map();
  const rows = await prisma.strategy.findMany({ where: { userId, name: { in: strategyNames } } });
  return new Map(rows.map(r => [r.name, r.trade as unknown as TradeConfig]));
}

// ── 청산 기록 ─────────────────────────────────────────────────

async function recordClose(
  userId: string,
  posId: string,
  exitPrice: number,
  exitReason: 'takeProfit' | 'stopLoss' | 'timeout' | 'manual' | 'rsiOverheat' | 'signalReversal',
  broadcast: (data: unknown) => void
) {
  const pos = await prisma.livePosition.findUnique({ where: { id: posId } });
  if (!pos) return null;

  // 그리드 추가진입이 있으면 avgEntryPrice/totalEntryUsdt 기준으로 PnL 계산 (가상거래 closePaperPosition과 동일)
  const avgEntry  = pos.avgEntryPrice  > 0 ? pos.avgEntryPrice  : pos.entryPrice;
  const totalUsdt = pos.totalEntryUsdt > 0 ? pos.totalEntryUsdt : pos.entryAmountUsdt;

  const pnlPct  = ((avgEntry - exitPrice) / avgEntry) * 100 * pos.leverage * dirSign(pos.side as Side);
  const pnlUsdt = totalUsdt * pnlPct / 100;

  const [log] = await prisma.$transaction([
    prisma.liveTradeLog.create({
      data: {
        userId, symbol: pos.symbol, side: pos.side,
        entryTime: pos.openedAt, exitTime: new Date(),
        entryPrice: pos.entryPrice, exitPrice,
        pnlPct, pnlUsdt, exitReason,
        entryAmountUsdt: pos.entryAmountUsdt,
        leverage: pos.leverage, strategyName: pos.strategyName
      }
    }),
    prisma.livePosition.delete({ where: { id: posId } })
  ]);

  gridFailureCooldown.delete(`${userId}:${posId}`);

  const emoji = exitReason === 'takeProfit' ? '✅' : exitReason === 'stopLoss' ? '❌'
    : exitReason === 'rsiOverheat' ? '🔥' : exitReason === 'signalReversal' ? '🔄' : '⏰';
  addLog(userId,
    `${emoji} [청산] ${pos.symbol} (${exitReason}) ${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(2)}% | $${pnlUsdt.toFixed(2)}`,
    'close'
  );
  broadcast({ type: 'live_close', data: log });
  return log;
}

// ── TP/SL 자동 체결 동기화 ────────────────────────────────────

async function syncClosed(userId: string, binanceSvc: BinanceService, broadcast: (data: unknown) => void) {
  const positions = await prisma.livePosition.findMany({ where: { userId } });
  if (positions.length === 0) return;

  const binancePos = await binanceSvc.getPositions();

  for (const pos of positions) {
    const posSide = pos.side as Side;
    // 헤지모드에서 롱/숏이 같은 심볼에 동시에 있을 수 있어 방향부호까지 맞춰 매칭
    if (findBinancePosition(binancePos as any[], pos.symbol, posSide)) continue;

    // 스탠딩 주문 없는 포지션은 monitorNonOrderPositions에서 가격 모니터링으로 처리
    if (pos.tpOrderId === null) {
      await recordClose(userId, pos.id, pos.entryPrice, 'takeProfit', broadcast);
      continue;
    }

    // Binance에서 포지션이 사라짐 → TP 또는 SL 체결됨
    // TP/SL 각각 독립적으로 조회 — 한 주문 조회가 실패해도 나머지를 반드시 확인
    // 주의: 예전엔 여기 exitPrice/exitReason이 'takeProfit'+tpPrice로 초기화돼 있어서, 아래 세
    // 방법이 전부 실패(조회 오류 등)하면 실제로는 손절인데도 "가짜 익절"로 잘못 기록되는 심각한
    // 버그가 있었음(FF/MUBARAK 실거래로 확인 — 손절인데 정확히 설정된 익절 목표가로 기록됨).
    // 이제 셋 다 실패하면 아예 기록하지 않고 다음 사이클(15초 후)에 재시도 — 잘못된 값을
    // 기록하는 것보다 늦게라도 정확히 기록하는 게 훨씬 안전함.
    let exitPrice: number | null = null;
    let exitReason: 'takeProfit' | 'stopLoss' | null = null;

    let tpOrderData: any = null;
    let slOrderData: any = null;
    try { tpOrderData = await binanceSvc.getAlgoOrder(Number(pos.tpOrderId)); } catch { /* 조회 실패 */ }
    try { slOrderData = await binanceSvc.getAlgoOrder(Number(pos.slOrderId)); } catch { /* 조회 실패 */ }

    if (tpOrderData?.algoStatus === 'TRIGGERED') {
      exitPrice  = await extractAlgoExitPrice(binanceSvc, pos.symbol, tpOrderData, pos.takeProfitPrice);
      exitReason = 'takeProfit';
      await binanceSvc.cancelAlgoOrder(Number(pos.slOrderId)).catch(() => {});
    } else if (slOrderData?.algoStatus === 'TRIGGERED') {
      exitPrice  = await extractAlgoExitPrice(binanceSvc, pos.symbol, slOrderData, pos.stopLossPrice);
      exitReason = 'stopLoss';
      await binanceSvc.cancelAlgoOrder(Number(pos.tpOrderId)).catch(() => {});
    } else {
      // 청산(Liquidation) 또는 기타 — TP/SL 알고 주문이 모두 미체결(또는 조회 실패)이면
      // userTrades로 실제 체결가 조회. Binance userTrades는 조회 구간이 7일을 넘으면 에러가
      // 나므로(예전엔 pos.openedAt을 그대로 써서 오래 보유한 포지션에서 항상 실패했음), 최근
      // 6일로 제한해서 조회 — 어차피 찾는 건 "방금 일어난" 청산 체결이라 최근 구간이면 충분
      try {
        const lookbackStart = Math.max(pos.openedAt.getTime(), Date.now() - 6 * 24 * 3_600_000);
        const trades = await binanceSvc.getUserTrades(pos.symbol, lookbackStart);
        // 포지션을 닫는 방향 체결(숏 청산=BUY, 롱 청산=SELL) 중 가장 최신
        const closeSide = posSide === 'SHORT' ? 'BUY' : 'SELL';
        const closeTrades = (trades as any[]).filter(t => t.side === closeSide);
        if (closeTrades.length > 0) {
          // 여러 부분 체결 → 수량 가중 평균가
          const totalQty = closeTrades.reduce((s: number, t: any) => s + parseFloat(t.qty), 0);
          exitPrice = closeTrades.reduce((s: number, t: any) => s + parseFloat(t.price) * parseFloat(t.qty), 0) / totalQty;
          // 숏: 청산가 > 진입가이면 손실(강제청산/SL) / 롱: 반대
          const isLoss = posSide === 'SHORT' ? exitPrice > pos.entryPrice : exitPrice < pos.entryPrice;
          exitReason = isLoss ? 'stopLoss' : 'takeProfit';
        }
      } catch (e: any) {
        addLog(userId, `${pos.symbol} 청산 사유 조회 실패 — 다음 사이클에 재시도: ${e.response?.data?.msg ?? e.message}`, 'error');
      }
    }

    if (exitReason === null || exitPrice === null) {
      addLog(userId, `⚠ ${pos.symbol} 실제 종료 사유를 아직 확정 못함 — 다음 사이클에 재시도 (잘못된 값 기록 방지)`, 'error');
      continue;
    }

    await recordClose(userId, pos.id, exitPrice, exitReason, broadcast);
  }
}

// ── 타임아웃 청산 ─────────────────────────────────────────────

async function closeTimedOut(userId: string, binanceSvc: BinanceService, broadcast: (data: unknown) => void) {
  const positions = await prisma.livePosition.findMany({ where: { userId } });
  const expired   = positions.filter(p => Date.now() >= p.expiresAt.getTime());
  if (expired.length === 0) return;

  const isHedge = await getHedgeMode(userId, binanceSvc);

  for (const pos of expired) {
    try {
      await binanceSvc.cancelAllOrders(pos.symbol);
      await binanceSvc.cancelAllAlgoOrders(pos.symbol).catch(() => {});
      const binancePositions = await binanceSvc.getPositions();
      // 헤지모드에서 롱/숏이 같은 심볼에 동시에 있을 수 있어 방향부호까지 맞춰 매칭
      const binPos = findBinancePosition(binancePositions as any[], pos.symbol, pos.side as Side);

      if (binPos) {
        const exitPrice = await placeCloseOrderAndGetExitPrice(
          binanceSvc, pos.symbol, pos.side as 'SHORT' | 'LONG',
          Math.abs(parseFloat(binPos.positionAmt)).toString(), isHedge,
          parseFloat(binPos.markPrice)
        );
        await recordClose(userId, pos.id, exitPrice, 'timeout', broadcast);
      } else {
        await prisma.livePosition.delete({ where: { id: pos.id } });
      }
    } catch (e: any) {
      addLog(userId, `타임아웃 청산 오류 ${pos.symbol}: ${e.message}`, 'error');
    }
  }
}

// ── RSI 반전 조기청산 (익절 확정, 가상거래와 동일 로직) ─────────

async function closeOnRsiReversal(userId: string, binanceSvc: BinanceService, broadcast: (data: unknown) => void) {
  const positions = await prisma.livePosition.findMany({ where: { userId } });
  if (positions.length === 0) return;

  const tradeMap = await getStrategyTrades(userId, [...new Set(positions.map(p => p.strategyName))]);
  const candidates = positions.filter(p => (tradeMap.get(p.strategyName)?.rsiExitThreshold ?? null) !== null);
  if (candidates.length === 0) return;

  const isHedge          = await getHedgeMode(userId, binanceSvc);
  const binancePositions = await binanceSvc.getPositions();

  for (const pos of candidates) {
    const posSide = pos.side as Side;
    const threshold = tradeMap.get(pos.strategyName)!.rsiExitThreshold!;
    const rsi14 = await fetchRsi14(pos.symbol);
    // 숏은 rsiExitThreshold 미만(과매수→정상화)이면, 롱은 초과(과매도→정상화)면 조기 청산(가상거래와 동일 로직)
    const reversed = rsi14 !== null && (posSide === 'SHORT' ? rsi14 < threshold : rsi14 > threshold);
    if (!reversed) continue;

    try {
      await binanceSvc.cancelAllOrders(pos.symbol);
      await binanceSvc.cancelAllAlgoOrders(pos.symbol).catch(() => {});
      const binPos = findBinancePosition(binancePositions as any[], pos.symbol, posSide);

      if (binPos) {
        const exitPrice = await placeCloseOrderAndGetExitPrice(
          binanceSvc, pos.symbol, pos.side as 'SHORT' | 'LONG',
          Math.abs(parseFloat(binPos.positionAmt)).toString(), isHedge,
          parseFloat(binPos.markPrice)
        );
        await recordClose(userId, pos.id, exitPrice, 'signalReversal', broadcast);
      } else {
        await prisma.livePosition.delete({ where: { id: pos.id } });
      }
    } catch (e: any) {
      addLog(userId, `RSI 반전 청산 오류 ${pos.symbol}: ${e.message}`, 'error');
    }
  }
}

// ── 신규 포지션 진입 ──────────────────────────────────────────

// 진입 가능 여부만 조용히 확인 (보유 중·손실 이력 영구 금지·재진입 쿨다운) — openLivePosition과 같은 조건.
// 스캐너가 AI 판정 전에 호출: 어차피 진입 안 할 신호에 AI 판정·기록을 남기지 않기 위해
// (로그는 openLivePosition이 그대로 남김 — 여기선 판정 여부만 결정)
export async function isLiveEntryEligible(userId: string, symbol: string, trade: TradeConfig, side: Side): Promise<boolean> {
  if (await prisma.livePosition.findFirst({ where: { userId, symbol, side } })) return false;
  if (trade.blockLossSymbols) {
    if (await prisma.liveTradeLog.findFirst({ where: { userId, symbol, pnlUsdt: { lte: 0 } } })) return false;
  }
  const lastClose = await prisma.liveTradeLog.findFirst({ where: { userId, symbol }, orderBy: { exitTime: 'desc' } });
  if (lastClose) {
    const cooldownHours = resolveReEntryCooldownHours(trade, lastClose.pnlUsdt > 0);
    if (cooldownHours && cooldownHours * 3_600_000 - (Date.now() - lastClose.exitTime.getTime()) > 0) return false;
  }
  return true;
}

// 동시 보유 제한·처리 중 중복 방지를 거쳐 진입 (주문은 openLivePositionInner)
export function openLivePosition(
  userId: string, symbol: string, entryPrice: number, strategyName: string, trade: TradeConfig, side: Side, broadcast: (data: unknown) => void
) {
  return withEntrySlot('live', userId, strategyName, trade, symbol, side,
    () => openLivePositionInner(userId, symbol, entryPrice, strategyName, trade, side, broadcast));
}

async function openLivePositionInner(
  userId: string,
  symbol: string,
  entryPrice: number,
  strategyName: string,
  trade: TradeConfig,
  side: Side,
  broadcast: (data: unknown) => void
) {
  const existingSame = await prisma.livePosition.findFirst({ where: { userId, symbol, side } });
  if (existingSame) return null;

  if (trade.blockLossSymbols) {
    const anyLoss = await prisma.liveTradeLog.findFirst({ where: { userId, symbol, pnlUsdt: { lte: 0 } } });
    if (anyLoss) {
      addLog(userId, `🚫 ${symbol}: 과거 손실 이력으로 영구 재진입 금지 설정됨`);
      return null;
    }
  }

  const lastClose = await prisma.liveTradeLog.findFirst({
    where:   { userId, symbol },
    orderBy: { exitTime: 'desc' }
  });
  if (lastClose) {
    const cooldownHours = resolveReEntryCooldownHours(trade, lastClose.pnlUsdt > 0);
    if (cooldownHours) {
      const remainingMs = cooldownHours * 3_600_000 - (Date.now() - lastClose.exitTime.getTime());
      if (remainingMs > 0) {
        addLog(userId, `⏳ 재진입 쿨다운 ${symbol}: ${(remainingMs / 3_600_000).toFixed(1)}h 남음 (최근 청산: ${lastClose.exitReason})`);
        return null;
      }
    }
  }

  const binanceSvc = await getUserBinance(userId);

  // 코인당 롱/숏 최대 1개씩 동시 보유 허용(가상거래와 동일 정책) — 단, 반대 방향이 이미 있는데
  // 헤지모드가 꺼져 있으면 새 주문이 기존 포지션을 netting/reduce해버리는 사고로 이어짐
  const oppositeSide = side === 'SHORT' ? 'LONG' : 'SHORT';
  const existingOpposite = await prisma.livePosition.findFirst({ where: { userId, symbol, side: oppositeSide } });
  if (existingOpposite) {
    const isHedgeCheck = await getHedgeMode(userId, binanceSvc);
    if (!isHedgeCheck) {
      addLog(userId,
        `⏭️ ${symbol}: 반대방향(${oppositeSide}) 포지션 보유 중 + 헤지모드 꺼짐 — 동시 진입 불가 (Binance에서 헤지모드 활성화 필요)`,
        'error'
      );
      return null;
    }
  }

  // 잔액 사전 확인 (부족 시 주문 없이 조기 종료)
  try {
    const accountInfo      = await binanceSvc.getAccountInfo();
    const availableBalance = parseFloat(accountInfo.availableBalance ?? '0');
    if (availableBalance < trade.entryAmountUsdt) {
      addLog(userId,
        `💰 잔액 부족 ${symbol}: 가용 $${availableBalance.toFixed(2)} < 필요 $${trade.entryAmountUsdt}`,
        'error'
      );
      return null;
    }
  } catch (e: any) {
    addLog(userId, `잔액 조회 실패 ${symbol}: ${e.response?.data?.msg ?? e.message}`, 'error');
    return null;
  }

  let isHedge = false;
  const posSide = side;
  const closeSide = posSide === 'SHORT' ? 'BUY' : 'SELL'; // TP/SL/긴급청산 등 포지션을 "닫는" 방향

  try {
    await binanceSvc.setMarginType(symbol, 'ISOLATED');
    await binanceSvc.setLeverage(symbol, trade.leverage);

    const info       = await binanceSvc.getFuturesExchangeInfo();
    const symbolInfo = info.symbols.find((s: any) => s.symbol === symbol);
    const qtyPrec    = symbolInfo?.quantityPrecision  ?? 2;
    const pricePrec  = symbolInfo?.pricePrecision     ?? 2;

    const qty = parseFloat((trade.entryAmountUsdt * trade.leverage / entryPrice).toFixed(qtyPrec));
    if (qty <= 0) {
      addLog(userId, `수량 계산 오류 ${symbol}: qty=${qty} (진입금 $${trade.entryAmountUsdt}, 레버리지 ${trade.leverage}x, 가격 $${entryPrice})`, 'error');
      return null;
    }

    const gridEnabled = trade.gridEnabled !== false;

    isHedge = await getHedgeMode(userId, binanceSvc);
    let entryOrder  = await binanceSvc.placeOrder({
      symbol, side: posSide === 'SHORT' ? 'SELL' : 'BUY', type: 'MARKET', quantity: qty.toString(),
      ...(isHedge ? { positionSide: posSide } : {})
    });
    // MARKET 주문은 체결이 비동기로 마무리될 수 있어(특히 유동성 낮은 코인) 완전 체결 상태를 재조회
    for (let i = 0; i < 5 && entryOrder.status !== 'FILLED'; i++) {
      await new Promise(r => setTimeout(r, 200));
      try { entryOrder = await binanceSvc.getOrder(symbol, entryOrder.orderId); } catch { break; }
    }
    const filledQty   = parseFloat(entryOrder.executedQty || '0') || qty;
    let actualEntry = extractFillPrice(entryOrder, entryPrice);
    const safetyPct = trade.liquidationSafetyPct ?? 99;

    // 실제 청산가 + 실제 평균단가(entryPrice)를 먼저 조회 — 우리 그리드/SL 계산식(펀딩비/수수료/
    // 실제 유지증거금률 미반영)이 Binance 실제 청산가보다 낙관적일 수 있어, 안전마진 밖에 있는
    // 그리드 레벨은 애초에 등록하지 않음. entryPrice도 우리가 추출한 체결가 대신 바이낸스가 실제
    // 계산한 값으로 덮어써서 이후 TP/SL 계산 기준점이 어긋나지 않게 함.
    let liqPrice = 0;
    try {
      const posAfterEntry = findBinancePosition(await binanceSvc.getPositions(), symbol, posSide);
      if (posAfterEntry) {
        const realEntryPrice = parseFloat(posAfterEntry.entryPrice);
        if (realEntryPrice > 0) actualEntry = realEntryPrice;
        liqPrice = parseFloat(posAfterEntry.liquidationPrice) || 0;
      }
      if (liqPrice > 0) {
        const pct = ((liqPrice - actualEntry) / actualEntry * 100).toFixed(1);
        addLog(userId, `📊 ${symbol} 실제 청산가(진입 시): $${liqPrice.toPrecision(5)} (실제진입가 $${actualEntry.toPrecision(5)} 대비 +${pct}%, 마진타입=${posAfterEntry?.marginType ?? '?'}, 격리지갑=$${posAfterEntry?.isolatedWallet ?? '?'})`, 'info');
      }
    } catch { /* 조회 실패 시 우리 쪽 체결가/안전캡 미적용으로 계속 진행 */ }

    // TP/SL/그리드는 신호 가격이 아니라 실제 체결가(actualEntry, 위에서 바이낸스 실제값으로 보정됨) 기준으로 계산
    const tpPrice = calcTakeProfitPrice(actualEntry, trade.takeProfitPct, posSide);

    let gridPrices = gridEnabled
      ? calcPdfGridPrices(actualEntry, trade.leverage, trade.gridLevels, trade.gridSpacing, posSide)
      : [];
    if (gridEnabled) {
      const before = gridPrices.length;
      gridPrices = truncateGridsToSafeZone(gridPrices, actualEntry, liqPrice, safetyPct, posSide);
      if (gridPrices.length < before) {
        addLog(userId,
          `⚠️ ${symbol} 청산가 안전마진(${safetyPct}%) 내에 그리드 ${gridPrices.length}/${before}차까지만 여유 있음`,
          'info'
        );
      }
    }

    let slPrice = gridEnabled
      ? calcPdfStopLoss(actualEntry, trade.leverage, gridPrices.length, trade.gridSpacing, posSide)
      : calcSimpleStopLoss(actualEntry, trade.stopLossPct, posSide);
    slPrice = capSlWithLiquidation(slPrice, actualEntry, liqPrice, safetyPct, posSide);

    let tpOrderId: bigint | null = null;
    let slOrderId: bigint | null = null;

    try {
      // 2025-12-09 Binance 정책 변경: STOP_MARKET/TAKE_PROFIT_MARKET은 /fapi/v1/order에서 막히고
      // 전용 Algo Order API(/fapi/v1/algoOrder)로 등록해야 함 (-4120 STOP_ORDER_SWITCH_ALGO)
      const tpOrder = await binanceSvc.placeAlgoOrder({
        symbol, side: closeSide, type: 'TAKE_PROFIT_MARKET',
        triggerPrice: tpPrice.toFixed(pricePrec), closePosition: true,
        ...(isHedge ? { positionSide: posSide } : {})
      });
      try {
        const slOrder = await binanceSvc.placeAlgoOrder({
          symbol, side: closeSide, type: 'STOP_MARKET',
          triggerPrice: slPrice.toFixed(pricePrec), closePosition: true,
          ...(isHedge ? { positionSide: posSide } : {})
        });
        tpOrderId = BigInt(tpOrder.algoId);
        slOrderId = BigInt(slOrder.algoId);
      } catch (slErr: any) {
        // SL 실패 → TP도 취소 후 모니터링으로 전환 (dangling 방지)
        await binanceSvc.cancelAlgoOrder(tpOrder.algoId).catch(() => {});
        addLog(userId, `${symbol} SL 등록 실패 (${slErr.response?.data?.msg ?? slErr.message}) — 스캐너 모니터링 전환`, 'error');
      }
    } catch (tpErr: any) {
      addLog(userId, `${symbol} TP/SL 등록 실패 (${tpErr.response?.data?.msg ?? tpErr.message}) — 스캐너 모니터링 전환`, 'error');
    }

    const pos = await prisma.livePosition.create({
      data: {
        userId, symbol, side: posSide, qty: filledQty,
        entryPrice: actualEntry, avgEntryPrice: actualEntry,
        totalEntryUsdt: trade.entryAmountUsdt,
        gridPrices:  gridPrices as any,
        gridsFilled: 0,
        takeProfitPrice: tpPrice, stopLossPrice: slPrice,
        tpOrderId, slOrderId,
        entryAmountUsdt: trade.entryAmountUsdt, leverage: trade.leverage,
        expiresAt: trade.maxDurationHours != null
          ? new Date(Date.now() + trade.maxDurationHours * 3_600_000)
          : new Date(Date.now() + 365 * 24 * 3_600_000),
        strategyName
      }
    });

    addLog(userId,
      `📈 [진입] ${symbol} @ $${actualEntry.toPrecision(5)} | qty ${filledQty} | TP $${tpPrice.toPrecision(4)} | SL $${slPrice.toPrecision(4)}`,
      'signal'
    );
    broadcast({ type: 'live_signal', data: { ...pos, tpOrderId: pos.tpOrderId?.toString() ?? null, slOrderId: pos.slOrderId?.toString() ?? null } });
    return pos;
  } catch (e: any) {
    const errMsg = e.response?.data?.msg ?? e.message;
    addLog(userId, `진입 실패 ${symbol}: ${errMsg}`, 'error');
    // 진입 주문 성공 후 TP/SL 등록 실패 시 긴급 청산
    try {
      await binanceSvc.cancelAllOrders(symbol);
      await binanceSvc.cancelAllAlgoOrders(symbol).catch(() => {});
      const binancePositions = await binanceSvc.getPositions();
      const binPos = findBinancePosition(binancePositions, symbol, posSide);
      if (binPos) {
        await binanceSvc.placeOrder(
          closeOrderParams(symbol, posSide, Math.abs(parseFloat(binPos.positionAmt)).toString(), isHedge)
        );
        addLog(userId, `⚠️ 긴급 청산 완료 ${symbol}`, 'error');
      }
    } catch (e2: any) {
      addLog(userId,
        `⛔ 긴급 청산 실패 ${symbol}: ${e2.response?.data?.msg ?? e2.message} — Binance에서 수동 확인 필요`,
        'error'
      );
    }
    return null;
  }
}

// ── 수동 청산 ─────────────────────────────────────────────────

export async function closeLivePositionManual(
  userId: string,
  symbol: string,
  side: Side,
  broadcast: (data: unknown) => void
): Promise<boolean> {
  const pos = await prisma.livePosition.findFirst({ where: { userId, symbol, side } });
  if (!pos) return false;

  try {
    const binanceSvc = await getUserBinance(userId);
    const isHedge = await getHedgeMode(userId, binanceSvc);
    await binanceSvc.cancelAllOrders(symbol);
    await binanceSvc.cancelAllAlgoOrders(symbol).catch(() => {});

    const binancePositions = await binanceSvc.getPositions();
    const binPos = findBinancePosition(binancePositions, symbol, side);

    let exitPrice = pos.entryPrice;
    if (binPos) {
      exitPrice = await placeCloseOrderAndGetExitPrice(
        binanceSvc, symbol, pos.side as 'SHORT' | 'LONG',
        Math.abs(parseFloat(binPos.positionAmt)).toString(), isHedge,
        parseFloat(binPos.markPrice)
      );
    }

    await recordClose(userId, pos.id, exitPrice, 'manual', broadcast);
    return true;
  } catch (e: any) {
    addLog(userId, `수동 청산 오류 ${symbol}: ${e.message}`, 'error');
    return false;
  }
}

// ── 스탠딩 주문 없는 포지션 가격 모니터링 ────────────────────

async function monitorNonOrderPositions(userId: string, broadcast: (data: unknown) => void) {
  const positions = await prisma.livePosition.findMany({
    where: { userId, tpOrderId: null }
  });
  if (positions.length === 0) return;

  const binanceSvc = await getUserBinance(userId);
  const isHedge    = await getHedgeMode(userId, binanceSvc);
  const premiumIndex = await binance.getFuturesPremiumIndex();
  const priceMap   = new Map<string, number>(
    (premiumIndex as any[]).map(p => [p.symbol, parseFloat(p.markPrice)])
  );
  // 실제 청산 트리거된 포지션이 있을 때만 지연 호출 (계정별 인증 weight 절감)
  let binancePositionsCache: any[] | null = null;
  const getBinancePositions = async () => binancePositionsCache ?? (binancePositionsCache = await binanceSvc.getPositions());

  for (const pos of positions) {
    const price = priceMap.get(pos.symbol);
    if (price === undefined) continue;

    const posSide = pos.side as Side;
    let exitReason: 'takeProfit' | 'stopLoss' | null = null;
    let exitPrice = price;

    if (posSide === 'SHORT') {
      if      (price <= pos.takeProfitPrice) { exitReason = 'takeProfit'; exitPrice = pos.takeProfitPrice; }
      else if (price >= pos.stopLossPrice)   { exitReason = 'stopLoss';   exitPrice = pos.stopLossPrice;   }
    } else {
      if      (price >= pos.takeProfitPrice) { exitReason = 'takeProfit'; exitPrice = pos.takeProfitPrice; }
      else if (price <= pos.stopLossPrice)   { exitReason = 'stopLoss';   exitPrice = pos.stopLossPrice;   }
    }

    if (!exitReason) continue;

    try {
      const binPos = findBinancePosition(await getBinancePositions(), pos.symbol, posSide);
      if (binPos) {
        exitPrice = await placeCloseOrderAndGetExitPrice(
          binanceSvc, pos.symbol, pos.side as 'SHORT' | 'LONG',
          Math.abs(parseFloat(binPos.positionAmt)).toString(), isHedge,
          exitPrice
        );
      }
      await recordClose(userId, pos.id, exitPrice, exitReason, broadcast);
    } catch (e: any) {
      addLog(userId, `모니터링 청산 오류 ${pos.symbol}: ${e.message}`, 'error');
    }
  }
}

// ── 그리드 추가진입 (라이브) ──────────────────────────────────

async function fillLiveGrids(userId: string, binanceSvc: BinanceService, broadcast: (data: unknown) => void) {
  const positions = await prisma.livePosition.findMany({ where: { userId } });
  const gridPositions = positions.filter(pos => {
    const gp = Array.isArray(pos.gridPrices) ? pos.gridPrices as number[] : [];
    return gp.length > 0 && pos.gridsFilled < gp.length;
  });
  if (gridPositions.length === 0) return;

  // 가격은 공유 마크가격 스트림(계정별 인증 호출이 아닌 공개 데이터)에서 조회 —
  // getPositions()는 실제 포지션 수량이 필요한 순간(과열 청산 시)에만 지연 호출해 weight 절감
  const [premiumIndex, isHedge, exchInfo, accountInfo] = await Promise.all([
    binance.getFuturesPremiumIndex(),
    getHedgeMode(userId, binanceSvc),
    binanceSvc.getFuturesExchangeInfo(),
    binanceSvc.getAccountInfo()
  ]);
  const priceMap = new Map<string, number>(
    (premiumIndex as any[]).map(p => [p.symbol, parseFloat(p.markPrice)])
  );
  let binancePosCache: any[] | null = null;
  const getBinancePos = async () => binancePosCache ?? (binancePosCache = await binanceSvc.getPositions());
  // 같은 사이클 내 여러 포지션/그리드가 순차로 마진을 소비하므로 실제 체결마다 차감해가며 추적
  let availableBalance = parseFloat(accountInfo.availableBalance ?? '0');
  const tradeMap = await getStrategyTrades(userId, [...new Set(gridPositions.map(p => p.strategyName))]);

  for (const pos of gridPositions) {
    const price = priceMap.get(pos.symbol);
    if (!price) continue;

    const gridKey  = `${userId}:${pos.id}`;
    const lastFail = gridFailureCooldown.get(gridKey);
    if (lastFail && Date.now() - lastFail < GRID_RETRY_COOLDOWN_MS) continue;

    const posSide           = pos.side as Side;
    const closeSide          = posSide === 'SHORT' ? 'BUY' : 'SELL';
    const gridPrices        = pos.gridPrices as number[];
    const currentGridsFilled = pos.gridsFilled;

    // 순차적으로 도달한 그리드 수 계산 (숏: 위로 오른 그리드 / 롱: 아래로 내린 그리드)
    let gridsToFill = 0;
    for (let gi = currentGridsFilled; gi < gridPrices.length; gi++) {
      const reached = posSide === 'SHORT' ? price >= gridPrices[gi] : price <= gridPrices[gi];
      if (reached) gridsToFill++;
      else break;
    }
    if (gridsToFill === 0) continue;

    // 숏: 1100%/500%급 급등처럼 그리드를 계속 태우면 크게 잃는 상황 방지 (RSI 과열 이상 시 포기)
    // 롱: 반대로 급락이 계속되는 상황 방지 (RSI 과매도 이하 시 포기) — 가상거래와 동일 로직
    const gridSkipThreshold = tradeMap.get(pos.strategyName)?.gridRsiSkipThreshold ?? null;
    if (gridSkipThreshold !== null) {
      const rsi14 = await fetchRsi14(pos.symbol, '30m');
      const triggered = rsi14 !== null && (posSide === 'SHORT' ? rsi14 >= gridSkipThreshold : rsi14 <= gridSkipThreshold);
      if (triggered) {
        const label = posSide === 'SHORT' ? '과열' : '패닉(과매도)';
        addLog(userId, `🔥 RSI ${label}(${rsi14!.toFixed(1)}) 감지 ${pos.symbol} — 그리드 포기 + 즉시 전체청산`, 'info');
        try {
          await binanceSvc.cancelAllOrders(pos.symbol);
          await binanceSvc.cancelAllAlgoOrders(pos.symbol).catch(() => {});
          const binPosMatch = findBinancePosition(await getBinancePos(), pos.symbol, posSide);
          let exitPriceFinal = price;
          if (binPosMatch) {
            exitPriceFinal = await placeCloseOrderAndGetExitPrice(
              binanceSvc, pos.symbol, posSide,
              Math.abs(parseFloat(binPosMatch.positionAmt)).toString(), isHedge, price
            );
          }
          await recordClose(userId, pos.id, exitPriceFinal, 'rsiOverheat', broadcast);
        } catch (e: any) {
          addLog(userId, `RSI 과열 청산 오류 ${pos.symbol}: ${e.message}`, 'error');
        }
        continue;
      }
    }

    const symbolInfo = (exchInfo.symbols as any[]).find((s: any) => s.symbol === pos.symbol);
    const qtyPrec    = symbolInfo?.quantityPrecision ?? 2;
    const pricePrec  = symbolInfo?.pricePrecision    ?? 2;

    // 그리드 주문을 넣기 전에 기존(구) 평균단가 기준 TP/SL을 먼저 취소 — 그리드 체결 대기 +
    // 포지션 재조회 + 신규 SL 계산 사이(수 초~수십 초 소요 가능) 동안 예전의 더 타이트한 SL이
    // 바이낸스에 그대로 살아있으면, 그 사이 가격이 더 움직여 예전 SL이 먼저 발동해버리는 사고가
    // 생김(실제 발견된 사례). 취소를 먼저 해두면 그 공백 동안은 "무방비"가 될 뿐 "잘못된 조기
    // 발동"은 없앨 수 있어 — 무방비 쪽이 훨씬 안전한 실패 모드.
    const hadStandingOrders = pos.tpOrderId !== null && pos.slOrderId !== null;
    if (hadStandingOrders) {
      try {
        await binanceSvc.cancelAllAlgoOrders(pos.symbol);
      } catch (e: any) {
        addLog(userId, `${pos.symbol} 그리드 체결 전 기존 SL 취소 실패 — 이번 사이클 보류: ${e.response?.data?.msg ?? e.message}`, 'error');
        continue;
      }
    }

    let newAvgEntry  = pos.avgEntryPrice  > 0 ? pos.avgEntryPrice  : pos.entryPrice;
    let newTotalUsdt = pos.totalEntryUsdt > 0 ? pos.totalEntryUsdt : pos.entryAmountUsdt;
    let actualFilled = 0;

    for (let i = 0; i < gridsToFill; i++) {
      const gp      = gridPrices[currentGridsFilled + i];
      const gridQty = parseFloat((pos.entryAmountUsdt * pos.leverage / gp).toFixed(qtyPrec));

      // 마진 부족이 뻔한 주문을 매 15초 Binance에 반복 제출하지 않도록 사전 체크
      if (availableBalance < pos.entryAmountUsdt) {
        addLog(userId,
          `💰 마진 부족으로 그리드 보류 ${pos.symbol} ${currentGridsFilled + i + 1}차: 가용 $${availableBalance.toFixed(2)} < 필요 $${pos.entryAmountUsdt} — ${GRID_RETRY_COOLDOWN_MS / 60_000}분 후 재시도`,
          'error'
        );
        gridFailureCooldown.set(gridKey, Date.now());
        break;
      }

      try {
        let order = await binanceSvc.placeOrder({
          symbol: pos.symbol, side: posSide === 'SHORT' ? 'SELL' : 'BUY', type: 'MARKET',
          quantity: gridQty.toString(),
          ...(isHedge ? { positionSide: posSide } : {})
        });
        // MARKET 주문은 목표가(gp)와 실제 체결가가 다를 수 있어(특히 급등 구간) 실제 체결가로 평균단가 계산
        for (let r = 0; r < 5 && order.status !== 'FILLED'; r++) {
          await new Promise(res => setTimeout(res, 200));
          try { order = await binanceSvc.getOrder(pos.symbol, order.orderId); } catch { break; }
        }
        const actualGridPrice = extractFillPrice(order, gp);
        // 레벨마다 증거금은 같아도 체결가가 다르면 실제 수량이 달라 단순 산술평균은 바이낸스 실제
        // 평균단가와 어긋남 — 수량가중(조화평균) 방식으로 갱신 (아래에서 바이낸스 실제값으로 한 번 더 덮어씀)
        const updated = updateAvgEntryOnFill(newAvgEntry, newTotalUsdt, actualGridPrice, pos.entryAmountUsdt);
        newAvgEntry  = updated.avgEntry;
        newTotalUsdt = updated.totalUsdt;
        actualFilled++;
        availableBalance -= pos.entryAmountUsdt;
      } catch (e: any) {
        addLog(userId, `그리드 주문 실패 ${pos.symbol} ${currentGridsFilled + i + 1}차: ${e.response?.data?.msg ?? e.message}`, 'error');
        gridFailureCooldown.set(gridKey, Date.now());
        break;
      }
    }

    if (actualFilled === 0) {
      // 그리드 체결 실패 — 위에서 이미 취소한 기존 TP/SL을 가격 변경 없이 그대로 재등록해
      // 무방비 상태로 남지 않게 함
      if (hadStandingOrders) {
        try {
          const tpOrder = await binanceSvc.placeAlgoOrder({
            symbol: pos.symbol, side: closeSide, type: 'TAKE_PROFIT_MARKET',
            triggerPrice: pos.takeProfitPrice.toFixed(pricePrec), closePosition: true,
            ...(isHedge ? { positionSide: posSide } : {})
          });
          const slOrder = await binanceSvc.placeAlgoOrder({
            symbol: pos.symbol, side: closeSide, type: 'STOP_MARKET',
            triggerPrice: pos.stopLossPrice.toFixed(pricePrec), closePosition: true,
            ...(isHedge ? { positionSide: posSide } : {})
          });
          await prisma.livePosition.update({
            where: { id: pos.id },
            data: { tpOrderId: BigInt(tpOrder.algoId), slOrderId: BigInt(slOrder.algoId) }
          });
        } catch (e: any) {
          await prisma.livePosition.update({ where: { id: pos.id }, data: { tpOrderId: null, slOrderId: null } });
          addLog(userId, `${pos.symbol} 그리드 실패 후 기존 SL 재등록 실패 — 스캐너 모니터링 전환: ${e.response?.data?.msg ?? e.message}`, 'error');
        }
      }
      continue;
    }

    const newGridsFilled = currentGridsFilled + actualFilled;

    // 그리드가 실제로 체결된 순간(마진/수량이 이미 바뀐 시점) 즉시 avgEntryPrice/totalEntryUsdt/
    // gridsFilled를 먼저 반영 — 아래 TP/SL 재계산·알고주문 재등록은 API 호출이 여러 번 더 필요해
    // 시간이 걸리는데, 그 사이 포지션이 어떤 경로로든(레이스 컨디션, 수동청산 등) 먼저 종료돼버리면
    // recordClose가 avgEntryPrice=0(또는 그리드 체결 전 옛값)으로 폴백해 실제보다 훨씬 나쁜 손익을
    // 잘못 기록하는 사고가 있었음(ACE 실거래로 확인) — DB 갱신을 최대한 앞당겨 이 창을 최소화
    await prisma.livePosition.update({
      where: { id: pos.id },
      data: { gridsFilled: newGridsFilled, avgEntryPrice: newAvgEntry, totalEntryUsdt: newTotalUsdt }
    });

    // 그리드 체결로 평균단가가 올라간 만큼 TP/SL도 새 평균단가 기준으로 재계산 + 재등록
    // (안 하면 SL이 최초 진입가 기준 ISOLATED 99% 캡에 고정돼 있어, 남은 그리드가
    //  안전캡보다 먼 가격에 있으면 절대 채워질 수 없는 문제가 생김)
    let newTpPrice = pos.takeProfitPrice;
    let newSlPrice = pos.stopLossPrice;
    let newTpOrderId = pos.tpOrderId;
    let newSlOrderId = pos.slOrderId;

    const tradeCfg = tradeMap.get(pos.strategyName);
    if (tradeCfg) {
      // 그리드 체결 직후 실제 포지션을 다시 조회 — 청산가뿐 아니라 평균단가(entryPrice)도
      // 바이낸스가 계산한 실제(수량가중) 값으로 덮어써서 우리 쪽 근사식과 어긋나지 않게 함
      // (증거금은 레벨마다 동일해도 체결가가 다르면 실제 매수 수량이 달라, 우리가 자체 계산한
      //  평균단가가 바이낸스 실제 값보다 계속 높게 잡혀 SL 안전마진 기준점이 틀어지는 문제가 있었음)
      let liqPrice = 0;
      try {
        const freshPos = findBinancePosition(await binanceSvc.getPositions(), pos.symbol, posSide);
        if (freshPos) {
          const realEntryPrice = parseFloat(freshPos.entryPrice);
          if (realEntryPrice > 0) newAvgEntry = realEntryPrice;
          liqPrice = parseFloat(freshPos.liquidationPrice) || 0;
        }
        if (liqPrice > 0) {
          const pct = ((liqPrice - newAvgEntry) / newAvgEntry * 100).toFixed(1);
          addLog(userId, `📊 ${pos.symbol} 실제 청산가(그리드 체결 후): $${liqPrice.toPrecision(5)} (실제평균단가 $${newAvgEntry.toPrecision(5)} 대비 +${pct}%, 마진타입=${freshPos?.marginType ?? '?'}, 격리지갑=$${freshPos?.isolatedWallet ?? '?'}, 신규총증거금=$${newTotalUsdt})`, 'info');
        }
      } catch { /* 조회 실패 시 우리 쪽 근사 평균단가로 계속 진행 */ }

      const remainingLevels = gridPrices.length - newGridsFilled;
      newTpPrice = calcTakeProfitPrice(newAvgEntry, tradeCfg.takeProfitPct, posSide);
      newSlPrice = calcPdfStopLoss(newAvgEntry, pos.leverage, remainingLevels, tradeCfg.gridSpacing, posSide, newGridsFilled + 1);
      newSlPrice = capSlWithLiquidation(newSlPrice, newAvgEntry, liqPrice, tradeCfg.liquidationSafetyPct ?? 99, posSide);

      if (hadStandingOrders) {
        try {
          // 기존 알고주문은 그리드 주문을 넣기 전에 이미 취소했으므로 여기선 재등록만
          const tpOrder = await binanceSvc.placeAlgoOrder({
            symbol: pos.symbol, side: closeSide, type: 'TAKE_PROFIT_MARKET',
            triggerPrice: newTpPrice.toFixed(pricePrec), closePosition: true,
            ...(isHedge ? { positionSide: posSide } : {})
          });
          const slOrder = await binanceSvc.placeAlgoOrder({
            symbol: pos.symbol, side: closeSide, type: 'STOP_MARKET',
            triggerPrice: newSlPrice.toFixed(pricePrec), closePosition: true,
            ...(isHedge ? { positionSide: posSide } : {})
          });
          newTpOrderId = BigInt(tpOrder.algoId);
          newSlOrderId = BigInt(slOrder.algoId);
        } catch (e: any) {
          // 재등록 실패 시 dangling 방지 위해 취소 시도 + 스캐너 모니터링으로 전환
          await binanceSvc.cancelAllAlgoOrders(pos.symbol).catch(() => {});
          newTpOrderId = null;
          newSlOrderId = null;
          addLog(userId,
            `${pos.symbol} 그리드 체결 후 TP/SL 재등록 실패 (${e.response?.data?.msg ?? e.message}) — 스캐너 모니터링 전환`,
            'error'
          );
        }
      }
    } else if (hadStandingOrders) {
      // 전략 설정이 삭제되는 등 tradeCfg를 못 찾은 경우에도, 위에서 이미 기존 TP/SL을 취소했으므로
      // 가격 변경 없이 그대로 재등록해 무방비 상태로 남지 않게 함
      try {
        const tpOrder = await binanceSvc.placeAlgoOrder({
          symbol: pos.symbol, side: closeSide, type: 'TAKE_PROFIT_MARKET',
          triggerPrice: newTpPrice.toFixed(pricePrec), closePosition: true,
          ...(isHedge ? { positionSide: posSide } : {})
        });
        const slOrder = await binanceSvc.placeAlgoOrder({
          symbol: pos.symbol, side: closeSide, type: 'STOP_MARKET',
          triggerPrice: newSlPrice.toFixed(pricePrec), closePosition: true,
          ...(isHedge ? { positionSide: posSide } : {})
        });
        newTpOrderId = BigInt(tpOrder.algoId);
        newSlOrderId = BigInt(slOrder.algoId);
      } catch (e: any) {
        await binanceSvc.cancelAllAlgoOrders(pos.symbol).catch(() => {});
        newTpOrderId = null;
        newSlOrderId = null;
        addLog(userId, `${pos.symbol} 그리드 체결 후 기존 SL 재등록 실패 — 스캐너 모니터링 전환: ${e.response?.data?.msg ?? e.message}`, 'error');
      }
    }

    await prisma.livePosition.update({
      where: { id: pos.id },
      data: {
        gridsFilled: newGridsFilled, avgEntryPrice: newAvgEntry, totalEntryUsdt: newTotalUsdt,
        takeProfitPrice: newTpPrice, stopLossPrice: newSlPrice,
        tpOrderId: newTpOrderId, slOrderId: newSlOrderId
      }
    });
    addLog(userId,
      `📈 [그리드] ${pos.symbol} ${newGridsFilled}차 추가진입 | 평균진입가: $${newAvgEntry.toPrecision(5)} | TP $${newTpPrice.toPrecision(4)} | SL $${newSlPrice.toPrecision(4)}`,
      'signal'
    );
    broadcast({ type: 'live_grid_fill', data: { symbol: pos.symbol, gridsFilled: newGridsFilled, avgEntryPrice: newAvgEntry, takeProfitPrice: newTpPrice, stopLossPrice: newSlPrice } });
  }
}

// ── 그리드가 이미 전부 체결된 포지션의 평균단가/TP/SL 재검증 ──────────────
// 그리드가 다 채워진 포지션(gridsFilled >= gridPrices.length)은 앞으로 fillLiveGrids의 그리드
// 체결 이벤트가 다시는 일어나지 않아 — 그 함수 안에서만 재계산되는 avgEntryPrice/TP/SL은 과거
// 버그(공식 개선 전 계산값, 또는 DB 반영 전 종료 등)로 잘못 저장돼 있어도 영원히 방치됨(TUT/GWEI
// 실거래로 확인 — SL이 옛 공식값에 고정된 채 남아있었음). syncClosed/fillLiveGrids와 같은 주기로
// 매번 돌면서 바이낸스 실제값 기준으로 다시 계산해 다르면 자동으로 바로잡는다 — 서버 재시작
// (스캐너 자동 복원) 시에도, 평소 스캐너 사이클에서도 동일하게 적용됨.
async function resyncFullyFilledPositions(userId: string, binanceSvc: BinanceService, broadcast: (data: unknown) => void) {
  const positions = await prisma.livePosition.findMany({ where: { userId } });
  const fullyFilled = positions.filter(pos => {
    const gp = Array.isArray(pos.gridPrices) ? pos.gridPrices as number[] : [];
    return gp.length > 0 && pos.gridsFilled >= gp.length;
  });
  if (fullyFilled.length === 0) return;

  const isHedge          = await getHedgeMode(userId, binanceSvc);
  const exchInfo          = await binanceSvc.getFuturesExchangeInfo();
  const tradeMap          = await getStrategyTrades(userId, [...new Set(fullyFilled.map(p => p.strategyName))]);
  const binancePositions  = await binanceSvc.getPositions();

  for (const pos of fullyFilled) {
    const posSide   = pos.side as Side;
    const closeSide = posSide === 'SHORT' ? 'BUY' : 'SELL';
    const tradeCfg  = tradeMap.get(pos.strategyName);
    if (!tradeCfg) continue;

    const freshPos = findBinancePosition(binancePositions, pos.symbol, posSide);
    if (!freshPos) continue; // Binance에 없으면(청산됨 등) syncClosed가 별도로 처리

    const realEntryPrice = parseFloat(freshPos.entryPrice) || pos.avgEntryPrice || pos.entryPrice;
    // 총증거금 = 실제 수량 × 평균단가 ÷ 레버리지. (격리 지갑 잔액 isolatedWallet은 펀딩비가 빠져나가며 줄어들어
    // 그 값을 쓰면 청산 손익이 작게 계산되고, 펀딩비가 손익에서 한 번 더 빠지는 셈이 됐음)
    const realQty        = Math.abs(parseFloat(freshPos.positionAmt) || 0);
    const realTotalUsdt  = realQty > 0 && realEntryPrice > 0
      ? realQty * realEntryPrice / pos.leverage
      : (pos.totalEntryUsdt || pos.entryAmountUsdt);
    const liqPrice        = parseFloat(freshPos.liquidationPrice) || 0;

    const correctedTp = calcTakeProfitPrice(realEntryPrice, tradeCfg.takeProfitPct, posSide);
    let correctedSl   = calcPdfStopLoss(realEntryPrice, pos.leverage, 0, tradeCfg.gridSpacing, posSide, pos.gridsFilled + 1);
    correctedSl        = capSlWithLiquidation(correctedSl, realEntryPrice, liqPrice, tradeCfg.liquidationSafetyPct ?? 99, posSide);

    // 기존 값과 유의미하게(0.1% 이상) 다를 때만 실제로 취소/재등록 — 이미 맞는 값이면 매 사이클
    // 불필요한 API 호출/알고주문 재발급을 반복하지 않도록
    const avgDiffPct = Math.abs(realEntryPrice - pos.avgEntryPrice) / (pos.avgEntryPrice || realEntryPrice) * 100;
    const slDiffPct  = Math.abs(correctedSl - pos.stopLossPrice) / (pos.stopLossPrice || correctedSl) * 100;
    if (avgDiffPct < 0.1 && slDiffPct < 0.1) continue;

    const symbolInfo = (exchInfo.symbols as any[]).find((s: any) => s.symbol === pos.symbol);
    const pricePrec  = symbolInfo?.pricePrecision ?? 2;

    let newTpOrderId = pos.tpOrderId;
    let newSlOrderId = pos.slOrderId;

    if (pos.tpOrderId !== null && pos.slOrderId !== null) {
      try {
        await binanceSvc.cancelAllAlgoOrders(pos.symbol);
        const tpOrder = await binanceSvc.placeAlgoOrder({
          symbol: pos.symbol, side: closeSide, type: 'TAKE_PROFIT_MARKET',
          triggerPrice: correctedTp.toFixed(pricePrec), closePosition: true,
          ...(isHedge ? { positionSide: posSide } : {})
        });
        const slOrder = await binanceSvc.placeAlgoOrder({
          symbol: pos.symbol, side: closeSide, type: 'STOP_MARKET',
          triggerPrice: correctedSl.toFixed(pricePrec), closePosition: true,
          ...(isHedge ? { positionSide: posSide } : {})
        });
        newTpOrderId = BigInt(tpOrder.algoId);
        newSlOrderId = BigInt(slOrder.algoId);
      } catch (e: any) {
        addLog(userId, `${pos.symbol} 평균단가/SL 보정 재등록 실패 — 다음 사이클에 재시도: ${e.response?.data?.msg ?? e.message}`, 'error');
        continue; // 값은 갱신하지 않고 다음 사이클에 다시 시도
      }
    }

    await prisma.livePosition.update({
      where: { id: pos.id },
      data: {
        avgEntryPrice: realEntryPrice, totalEntryUsdt: realTotalUsdt,
        takeProfitPrice: correctedTp, stopLossPrice: correctedSl,
        tpOrderId: newTpOrderId, slOrderId: newSlOrderId
      }
    });
    addLog(userId,
      `🔧 ${pos.symbol} 평균단가/SL 보정 | 평균단가: $${realEntryPrice.toPrecision(5)} | TP $${correctedTp.toPrecision(4)} | SL $${correctedSl.toPrecision(4)}`,
      'info'
    );
    broadcast({ type: 'live_grid_fill', data: { symbol: pos.symbol, gridsFilled: pos.gridsFilled, avgEntryPrice: realEntryPrice, takeProfitPrice: correctedTp, stopLossPrice: correctedSl } });
  }
}

// ── 펀딩피·수수료 보충 (바이낸스 income 조회) ──────────────────
// 15초 사이클마다 조회하면 요청 한도(weight)를 금방 잡아먹으므로 5분에 한 번, 최대 20건만 처리.
// 종료 직후엔 income 반영이 늦을 수 있어 종료 2분이 지난 로그만 대상으로 함.
const FEE_SYNC_INTERVAL_MS = 5 * 60_000;
const FEE_SYNC_CHUNK_MS    = 7 * 86_400_000;
const feeSyncLastRun = new Map<string, number>();

async function syncTradeFees(userId: string, broadcast: (data: unknown) => void) {
  const last = feeSyncLastRun.get(userId) ?? 0;
  if (Date.now() - last < FEE_SYNC_INTERVAL_MS) return;
  feeSyncLastRun.set(userId, Date.now());

  const pending = await prisma.liveTradeLog.findMany({
    // 수수료가 0으로 저장된 기존 로그(이전 필터 버그로 잘못 채워진 것)도 다시 채우도록 함께 조회
    // 7일 넘은 로그는 income 조회 대상에서 제외 — 조회 불가능한 과거 로그가 take 20 슬롯을 차지해 새 로그를 막는 것 방지
    // pnlSynced=false: 실현손익을 바이낸스 값으로 아직 교체 안 한 로그 (도입 전 로그도 30일치는 한 번 보정)
    where:   { userId, exitTime: { gte: new Date(Date.now() - 30 * 86_400_000), lt: new Date(Date.now() - 2 * 60_000) }, OR: [{ feesSynced: false }, { feesSynced: true, commission: 0 }, { pnlSynced: false }] },
    orderBy: { exitTime: 'asc' },
    take:    20
  });
  if (pending.length === 0) return;

  let binanceSvc: BinanceService;
  try { binanceSvc = await getUserBinance(userId); } catch { return; }

  // 대상 로그 전체를 감싸는 구간을 한 번에 조회 — 심볼별·로그별 호출 대신 구간당 타입별 1~2회로 끝냄
  // (구간은 7일 단위로 나누고, 경계 중복을 피하려고 다음 청크는 e+1부터 시작)
  const windowStart = Math.min(...pending.map(l => l.entryTime.getTime())) - 60_000;
  const windowEnd   = Math.max(...pending.map(l => l.exitTime.getTime())) + 60_000;
  const fundingRows: any[] = [];
  const commissionAll: any[] = [];
  const realizedAll: any[] = [];
  try {
    let s = windowStart;
    while (s < windowEnd) {
      const e = Math.min(s + FEE_SYNC_CHUNK_MS - 1, windowEnd);
      fundingRows.push(...await binanceSvc.getIncomeAll('FUNDING_FEE', s, e));
      commissionAll.push(...await binanceSvc.getIncomeAll('COMMISSION', s, e));
      realizedAll.push(...await binanceSvc.getIncomeAll('REALIZED_PNL', s, e));
      s = e + 1;
    }
  } catch (e: any) {
    // 조회 실패 시 이번 회차는 중단하고 다음 주기에 재시도
    const msg = e.response?.data?.msg ?? e.message;
    const throttled = e.response?.status === 429 || e.response?.status === 418 || /Too many requests/i.test(msg);
    // IP 요청 한도에 걸린 경우 5분 뒤가 아니라 15분 뒤에 재시도해서 전체 스캐너 요청 부담을 줄임
    if (throttled) feeSyncLastRun.set(userId, Date.now() + 10 * 60_000);
    addLog(userId, `펀딩피/수수료 조회 실패: ${msg} — ${throttled ? '요청 한도 초과로 15분 뒤 재시도' : '다음 주기 재시도'}`, 'error');
    broadcast({ type: 'live_fees_synced', data: { count: 0 } });
    return;
  }

  for (const log of pending) {
    const start = log.entryTime.getTime() - 60_000;
    const end   = log.exitTime.getTime() + 60_000;
    // 심볼 + 거래 구간으로 필터. income 응답에는 positionSide가 없어서 방향 필터는 불가 —
    // 같은 심볼을 헤지 모드에서 롱/숏 동시 보유한 극히 드문 경우는 구간이 겹치면 섞일 수 있음
    const inLog = (r: any) => r.symbol === log.symbol && Number(r.time) >= start && Number(r.time) <= end;
    const fundingFee = fundingRows.filter(inLog).reduce((a, r) => a + parseFloat(r.income || '0'), 0);
    const comms      = commissionAll.filter(inLog);
    const commission = comms.reduce((a, r) => a + parseFloat(r.income || '0'), 0);
    // 체결이 있었던 거래는 수수료 내역이 반드시 있음 — 0건이면 조회가 덜 반영된 것이므로 확정하지 않고 재시도
    if (comms.length === 0) continue;
    // 실현손익(가격 손익, 펀딩·수수료 제외)은 앱 추정값 대신 바이낸스 실제값으로 — 그리드 체결가·수량 차이까지 반영
    const realized = realizedAll.filter(inLog);
    const pnlUsdt  = realized.length > 0 ? realized.reduce((a, r) => a + parseFloat(r.income || '0'), 0) : log.pnlUsdt;
    try {
      await prisma.liveTradeLog.update({
        where: { id: log.id },
        data:  { fundingFee, commission, feesSynced: true, pnlUsdt, pnlSynced: true }
      });
    } catch (e: any) {
      addLog(userId, `펀딩피/수수료 저장 실패 ${log.symbol}: ${e.message}`, 'error');
    }
  }
  broadcast({ type: 'live_fees_synced', data: { count: pending.length } });
}

// ── TP/SL 동기화 + 타임아웃 (mutex 보호) ─────────────────────

async function runSync(userId: string, broadcast: (data: unknown) => void) {
  const state = traders.get(userId);
  if (!state || state.isSyncing) return;
  state.isSyncing = true;
  try {
    const hasPositions = await prisma.livePosition.count({ where: { userId } });
    if (hasPositions > 0) {
      // 4개 하위 함수가 각자 인스턴스를 새로 만들면 인스턴스별 캐시(getPositions/getAccountInfo 등)가
      // 매번 무효화돼 15초 사이클 안에서도 Binance를 반복 호출하게 됨 — 하나로 공유해서 캐시 재사용
      const binanceSvc = await getUserBinance(userId);
      await syncClosed(userId, binanceSvc, broadcast);
      await fillLiveGrids(userId, binanceSvc, broadcast);
      await resyncFullyFilledPositions(userId, binanceSvc, broadcast);
      await closeOnRsiReversal(userId, binanceSvc, broadcast);
      await closeTimedOut(userId, binanceSvc, broadcast);
    }
    // 방금 종료된 거래는 포지션이 이미 0이어도 펀딩피/수수료를 채워야 하므로 이 블록 밖에서 처리
    await syncTradeFees(userId, broadcast);

    // 중지 예정: 포지션이 모두 닫혔으면 완전 중지
    if (state.isStopping) {
      const remaining = await prisma.livePosition.count({ where: { userId } });
      if (remaining === 0) {
        _clearUserInterval(userId);
        addLog(userId, '⏹ 모든 포지션 정리 완료 — 실거래 스캐너 중지됨', 'info');
        broadcast({ type: 'live_stopped', userId });
      } else {
        addLog(userId, `중지 예정 — 잔여 포지션 ${remaining}개 모니터링 중`);
      }
    }
  } catch (e: any) {
    addLog(userId, `동기화 오류: ${e.message}`, 'error');
  } finally {
    state.isSyncing = false;
  }
}

// ── 스캔 사이클 ───────────────────────────────────────────────

async function runLiveScanCycle(userId: string, broadcast: (data: unknown) => void) {
  const state = traders.get(userId);
  if (!state) return;

  // runSync는 isSyncing 플래그로 중복 실행 방지 — 15s sync 인터벌과 동시 실행 시 자동 skip
  await runSync(userId, broadcast);
  await monitorNonOrderPositions(userId, broadcast);

  if (state.isStopping) return;   // runSync에서 이미 처리

  // 신호 스캔 → 신규 진입
  const strategies = await loadStrategies(userId);
  if (strategies.length === 0) { addLog(userId, '활성 전략 없음'); return; }

  const btcDom = await getBtcDominance();
  for (const strategy of strategies) {
    try {
      const signals     = await scanMarket(strategy.conditions, strategy.side, btcDom);
      const fullSignals = signals.filter(s => s.signalScore >= 100);
      addLog(userId, `전략 "${strategy.name}"(${strategy.side}): 후보 ${signals.length}개, 충족 ${fullSignals.length}개`);
      for (const signal of fullSignals) {
        // 동시 보유 최대 개수 (전략에 설정했을 때만) — 자리가 없으면 남은 신호는 이번 스캔에서 건너뜀
        const full = await slotsFull('live', userId, strategy.name, strategy.trade);
        if (full) {
          if (shouldLogSlotsFull('live', userId, strategy.name)) {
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
        // 이미 보유 중·쿨다운 등으로 어차피 진입 안 할 신호는 AI 판정 생략 (판정 기록 중복 방지) — 진입 시도는 그대로 해서 기존 로그 유지
        const eligible = await isLiveEntryEligible(userId, signal.symbol, strategy.trade, strategy.side);
        const ml = !eligible ? null : await checkMlFilter(strategy, signal.symbol, 'live', { userId, price: signal.price }).catch((e: any) => {
          addLog(userId, `🤖 AI 필터 판정 실패 ${signal.symbol} — 필터 없이 진행: ${e.message}`, 'error');
          return null;
        });
        if (ml && !ml.pass) {
          if (ml.fresh) addLog(userId, `🤖 [AI 차단] ${signal.symbol} AI 점수 ${(ml.prob * 100).toFixed(0)}% < 기준 ${(ml.threshold * 100).toFixed(0)}% (24시간 동안 재판정 안 함)`, 'info');
          continue;
        }
        if (ml?.fresh) addLog(userId, `🤖 [AI 통과] ${signal.symbol} AI 점수 ${(ml.prob * 100).toFixed(0)}% ≥ 기준 ${(ml.threshold * 100).toFixed(0)}%`, 'info');
        await openLivePosition(userId, signal.symbol, signal.price, strategy.name, strategy.trade, strategy.side, broadcast);
      }
      broadcast({ type: 'live_scan', data: { signals: fullSignals, scannedAt: Date.now() } });
    } catch (e: any) {
      addLog(userId, `전략 "${strategy.name}" 스캔 오류: ${e.message}`, 'error');
    }
  }
}

function _clearUserInterval(userId: string) {
  const state = traders.get(userId);
  if (state?.interval)     { clearInterval(state.interval);     state.interval     = null; }
  if (state?.syncInterval) { clearInterval(state.syncInterval); state.syncInterval = null; }
  state && (state.isStopping = false);
  prisma.user.update({ where: { id: userId }, data: { liveActive: false } }).catch(() => {});
}

// ── 공개 API ─────────────────────────────────────────────────

export function isLiveRunning(userId: string)  { return !!(traders.get(userId)?.interval); }
export function isLiveStopping(userId: string) { return !!(traders.get(userId)?.isStopping); }
export function getLiveLog(userId: string)     { return traders.get(userId)?.log ?? []; }

export function getRunningLiveUserIds(): string[] {
  return Array.from(traders.entries())
    .filter(([, s]) => !!s.interval)
    .map(([id]) => id);
}

export function startLiveScanner(userId: string, broadcast: (data: unknown) => void) {
  const state = ensureState(userId);
  if (state.interval) {
    // 이미 도는 중 — "중지 예정"(포지션 정리 후 자동 종료 대기) 상태였다면 그 예약만 취소하고 계속 실행
    if (state.isStopping) {
      state.isStopping = false;
      prisma.user.update({ where: { id: userId }, data: { liveActive: true } }).catch(() => {});
      addLog(userId, '▶ 중지 예정 취소 — 계속 실행합니다', 'info');
      broadcast({ type: 'live_status', data: { stopping: false } });
    }
    return;
  }
  state.isStopping = false;
  state.isSyncing  = false;
  prisma.user.update({ where: { id: userId }, data: { liveActive: true } }).catch(() => {});
  addLog(userId, '🚀 실거래 스캐너 시작 (신호 스캔 1분 / TP·SL 감지 15초)', 'info');

  // 즉시 sync 후 신호 스캔
  runLiveScanCycle(userId, broadcast).catch(e => addLog(userId, `초기 스캔 오류: ${e.message}`, 'error'));

  // 15초마다 TP/SL 체결 + 타임아웃 감지 (main cycle과 mutex로 충돌 방지)
  state.syncInterval = setInterval(
    () => runSync(userId, broadcast).catch(e => addLog(userId, `sync 오류: ${e.message}`, 'error')),
    SYNC_INTERVAL_MS
  );

  // 60초마다 신호 스캔 + sync 시도
  state.interval = setInterval(
    () => runLiveScanCycle(userId, broadcast).catch(e => addLog(userId, `스캔 오류: ${e.message}`, 'error')),
    SCAN_INTERVAL_MS
  );
}

// ── 사용자 Binance 계좌 정보 ──────────────────────────────────

// ── 보유 중 포지션이 이미 낸 펀딩·수수료 (원금 점검용) ────────────────
// 바이낸스 지갑 잔고에는 보유 중 포지션의 진입·그리드 수수료와 지금까지의 펀딩이 이미 빠져 있지만,
// 앱의 순손익(거래 기록)에는 청산 후에야 들어감 → '지갑 잔고 − 순손익'이 보유 기간 동안 매일 움직임.
// 이 값을 함께 빼면 입출금이 없는 한 일정한 '원금'이 나옴. income 조회(weight 30)라 사용자별 5분 캐시
const openCostCache = new Map<string, { at: number; data: OpenPositionCosts }>();
export interface OpenPositionCosts {
  funding: number; commission: number; positions: number;
  perPosition: { symbol: string; side: string; openedAt: number; funding: number; commission: number }[];
}
export async function getOpenPositionCosts(userId: string): Promise<OpenPositionCosts> {
  const c = openCostCache.get(userId);
  if (c && Date.now() - c.at < 5 * 60_000) return c.data;
  const positions = await prisma.livePosition.findMany({ where: { userId }, select: { symbol: true, side: true, openedAt: true } });
  const data: OpenPositionCosts = { funding: 0, commission: 0, positions: positions.length, perPosition: [] };
  if (positions.length > 0) {
    const binanceSvc = await getUserBinance(userId);
    const start = Math.min(...positions.map(p => p.openedAt.getTime())) - 60_000;
    const end = Date.now();
    const funding: any[] = [], comm: any[] = [];
    for (let s = start; s < end; s = s + 7 * 86_400_000) {
      const e = Math.min(s + 7 * 86_400_000 - 1, end);
      funding.push(...await binanceSvc.getIncomeAll('FUNDING_FEE', s, e));
      comm.push(...await binanceSvc.getIncomeAll('COMMISSION', s, e));
    }
    for (const p of positions) {
      const from = p.openedAt.getTime() - 60_000;
      const mine = (r: any) => r.symbol === p.symbol && Number(r.time) >= from;
      const f = funding.filter(mine).reduce((a, r) => a + parseFloat(r.income || '0'), 0);
      const cm = comm.filter(mine).reduce((a, r) => a + parseFloat(r.income || '0'), 0);
      data.funding += f; data.commission += cm;
      data.perPosition.push({ symbol: p.symbol, side: p.side, openedAt: p.openedAt.getTime(), funding: f, commission: cm });
    }
  }
  openCostCache.set(userId, { at: Date.now(), data });
  return data;
}

export async function getLiveAccountInfo(userId: string) {
  const binanceSvc = await getUserBinance(userId);
  const info = await binanceSvc.getAccountInfo();
  return {
    totalWalletBalance:    parseFloat(info.totalWalletBalance    ?? '0'),
    availableBalance:      parseFloat(info.availableBalance      ?? '0'),
    totalUnrealizedProfit: parseFloat(info.totalUnrealizedProfit ?? '0'),
    totalMarginBalance:    parseFloat(info.totalMarginBalance    ?? '0'),
  };
}

export async function restoreLiveScanners(broadcast: (data: unknown) => void) {
  try {
    const activeUsers = await prisma.user.findMany({ where: { liveActive: true }, select: { id: true } });
    if (activeUsers.length === 0) return;
    console.log(`[LiveTrader] 서버 재시작 후 ${activeUsers.length}개 스캐너 복원 중...`);
    for (const { id } of activeUsers) {
      startLiveScanner(id, broadcast);
      console.log(`[LiveTrader] 복원: ${id.slice(0, 6)}`);
    }
  } catch (e: any) {
    console.error(`[LiveTrader] 복원 실패: ${e.message}`);
  }
}

export function stopLiveScanner(userId: string, broadcast: (data: unknown) => void) {
  const state = traders.get(userId);
  if (!state?.interval) return;

  (async () => {
    // 스캐너 모니터링 포지션(tpOrderId=null)은 스캐너 없이 관리 불가 → 즉시 청산
    const monitoringPositions = await prisma.livePosition.findMany({
      where: { userId, tpOrderId: null }
    });
    if (monitoringPositions.length > 0) {
      addLog(userId, `⚠ 스캐너 모니터링 포지션 ${monitoringPositions.length}개 자동 청산 중...`, 'info');
      try {
        const binanceSvc       = await getUserBinance(userId);
        const isHedge          = await getHedgeMode(userId, binanceSvc);
        const binancePositions = await binanceSvc.getPositions();
        for (const pos of monitoringPositions) {
          try {
            const binPos = findBinancePosition(binancePositions, pos.symbol, pos.side as Side);
            if (binPos) {
              const exitPrice = await placeCloseOrderAndGetExitPrice(
                binanceSvc, pos.symbol, pos.side as 'SHORT' | 'LONG',
                Math.abs(parseFloat(binPos.positionAmt)).toString(), isHedge,
                parseFloat(binPos.markPrice)
              );
              await recordClose(userId, pos.id, exitPrice, 'manual', broadcast);
            } else {
              await prisma.livePosition.delete({ where: { id: pos.id } });
            }
          } catch (e: any) {
            addLog(userId, `모니터링 포지션 청산 실패 ${pos.symbol}: ${e.message}`, 'error');
          }
        }
      } catch (e: any) {
        addLog(userId, `모니터링 포지션 청산 중 오류: ${e.message}`, 'error');
      }
    }

    const count = await prisma.livePosition.count({ where: { userId } });
    if (count === 0) {
      _clearUserInterval(userId);
      addLog(userId, '⏹ 실거래 스캐너 중지됨', 'info');
      broadcast({ type: 'live_stopped', userId });
    } else {
      state.isStopping = true;
      addLog(userId, `⏸ 중지 예정 — 잔여 포지션 ${count}개 정리 후 자동 중지`, 'info');
      broadcast({ type: 'live_status', data: { stopping: true, openCount: count } });
    }
  })().catch(e => addLog(userId, `중지 오류: ${e.message}`, 'error'));
}

export async function forceStopLiveScanner(userId: string, broadcast: (data: unknown) => void) {
  const state = traders.get(userId);
  if (!state?.interval) return;
  addLog(userId, '🛑 즉시 중지 — 모든 포지션 시장가 청산 시작', 'info');

  const positions = await prisma.livePosition.findMany({ where: { userId } });
  if (positions.length > 0) {
    const binanceSvc = await getUserBinance(userId);
    const isHedge = await getHedgeMode(userId, binanceSvc);
    for (const pos of positions) {
      try {
        await binanceSvc.cancelAllOrders(pos.symbol);
        await binanceSvc.cancelAllAlgoOrders(pos.symbol).catch(() => {});
        const binancePositions = await binanceSvc.getPositions();
        const binPos = findBinancePosition(binancePositions, pos.symbol, pos.side as Side);
        if (binPos) {
          const exitPrice = await placeCloseOrderAndGetExitPrice(
            binanceSvc, pos.symbol, pos.side as 'SHORT' | 'LONG',
            Math.abs(parseFloat(binPos.positionAmt)).toString(), isHedge,
            parseFloat(binPos.markPrice)
          );
          await recordClose(userId, pos.id, exitPrice, 'manual', broadcast);
        }
      } catch (e: any) {
        addLog(userId, `즉시 청산 오류 ${pos.symbol}: ${e.message}`, 'error');
      }
    }
  }

  _clearUserInterval(userId);
  addLog(userId, '⏹ 즉시 중지 완료', 'info');
  broadcast({ type: 'live_stopped', userId });
}

export async function getLivePositions(userId: string) {
  const positions = await prisma.livePosition.findMany({ where: { userId } });
  return positions.map(p => ({
    ...p,
    tpOrderId: p.tpOrderId?.toString() ?? null,
    slOrderId: p.slOrderId?.toString() ?? null
  }));
}

export async function getLivePositionsEnriched(userId: string) {
  const positions = await getLivePositions(userId);
  if (positions.length === 0) return [];

  // 우선순위: Binance positionRisk 실데이터 (펀딩 피 반영된 ROE% 정확히 일치)
  try {
    const binanceSvc    = await getUserBinance(userId);
    const allBinancePos = await binanceSvc.getPositions();
    // 심볼+방향부호로 매칭 — 헤지모드에서 같은 심볼에 롱/숏이 동시에 있을 수 있음
    const posMap = new Map<string, any>(
      (allBinancePos as any[])
        .filter((bp: any) => parseFloat(bp.positionAmt) !== 0)
        .map((bp: any) => [`${bp.symbol}:${parseFloat(bp.positionAmt) < 0 ? 'SHORT' : 'LONG'}`, bp])
    );
    return positions.map(pos => {
      const bp = posMap.get(`${pos.symbol}:${pos.side}`);
      if (!bp) return { ...pos, currentPrice: pos.entryPrice, pnlPct: 0, pnlUsdt: 0, liquidationPrice: null };
      const currentPrice   = parseFloat(bp.markPrice);
      const pnlUsdt        = parseFloat(bp.unRealizedProfit);
      const isolatedWallet = parseFloat(bp.isolatedWallet);
      // Binance ROE% = unrealizedProfit / isolatedWallet (펀딩 피 포함)
      const pnlPct = isolatedWallet > 0 ? (pnlUsdt / isolatedWallet) * 100 : 0;
      const liquidationPrice = parseFloat(bp.liquidationPrice) || null;
      return { ...pos, currentPrice, pnlPct, pnlUsdt, liquidationPrice };
    });
  } catch {
    // 폴백: markPrice 기반 계산 (펀딩 피 미반영, 청산가는 실제 포지션 조회 실패라 알 수 없음)
    try {
      const indices  = await binance.getFuturesPremiumIndex() as any[];
      const priceMap = new Map<string, number>(indices.map((m: any) => [m.symbol, parseFloat(m.markPrice)]));
      return positions.map(pos => {
        const currentPrice = priceMap.get(pos.symbol) ?? pos.entryPrice;
        const pnlPct  = ((pos.entryPrice - currentPrice) / pos.entryPrice) * 100 * pos.leverage * dirSign(pos.side as Side);
        const pnlUsdt = pos.entryAmountUsdt * pnlPct / 100;
        return { ...pos, currentPrice, pnlPct, pnlUsdt, liquidationPrice: null };
      });
    } catch {
      return positions.map(pos => ({ ...pos, currentPrice: pos.entryPrice, pnlPct: 0, pnlUsdt: 0, liquidationPrice: null }));
    }
  }
}

export async function getLiveTradeLogs(userId: string, limit = 50) {
  return prisma.liveTradeLog.findMany({
    where:   { userId },
    orderBy: { exitTime: 'desc' },
    take:    limit
  });
}

// 전체 거래 로그 페이지네이션 조회 (limit 상한 없이 전체 이력 탐색용)
export async function getLiveTradeLogsPaginated(userId: string, page: number, pageSize: number, strategyName?: string) {
  const where = { userId, ...(strategyName ? { strategyName } : {}) };
  const [logs, total, strategyNames] = await Promise.all([
    prisma.liveTradeLog.findMany({ where, orderBy: { exitTime: 'desc' }, skip: (page - 1) * pageSize, take: pageSize }),
    prisma.liveTradeLog.count({ where }),
    prisma.liveTradeLog.findMany({ where: { userId }, distinct: ['strategyName'], select: { strategyName: true }, orderBy: { strategyName: 'asc' } })
  ]);
  return { logs, total, page, pageSize, strategyNames: strategyNames.map(s => s.strategyName) };
}
