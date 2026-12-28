import prisma from '../lib/prisma';
import { TradeConfig, Side } from '../types';

// ── 전략별 동시 보유 최대 개수 (trade.maxOpenPositions) ─────────────
// 폭락 다음 날처럼 거의 모든 코인이 한꺼번에 조건을 만족하는 날, 한 전략이 잔고를 전부 써버리는 것을 막음.
// 포지션 수 기준(그리드 추가분은 세지 않음), 같은 전략 이름으로 열린 포지션만 셈.
export type SlotKind = 'live' | 'paper';

/** 제한 개수. null = 제한 없음 (미설정·0·잘못된 값) */
export function maxOpenOf(trade: TradeConfig): number | null {
  const n = Math.floor(Number(trade.maxOpenPositions));
  return n >= 1 ? n : null;
}

export function countOpen(kind: SlotKind, userId: string, strategyName: string): Promise<number> {
  return kind === 'live'
    ? prisma.livePosition.count({ where: { userId, strategyName } })
    : prisma.paperPosition.count({ where: { strategyName, wallet: { userId } } });
}

/** 스캐너용: 자리가 다 찼으면 { open, max }, 아니면 null. 제한이 없으면 DB 조회도 안 함 */
export async function slotsFull(kind: SlotKind, userId: string, strategyName: string, trade: TradeConfig): Promise<{ open: number; max: number } | null> {
  const max = maxOpenOf(trade);
  if (max === null) return null;
  const open = await countOpen(kind, userId, strategyName);
  return open >= max ? { open, max } : null;
}

// 진입 처리 중인 주문. 신호가 많으면 한 스캔이 1분을 넘겨 다음 스캔과 겹치는데, 포지션은 주문이 끝난 뒤에야
// DB에 남으므로 DB만 보면 개수를 넘기거나 같은 코인에 두 번 주문할 수 있음 → 처리 중인 것도 함께 셈
const inFlight = new Map<string, { strategyName: string }>();

/** 자리를 먼저 잡고 fn(실제 진입)을 실행. 같은 코인·방향이 처리 중이거나 자리가 없으면 실행하지 않고 null */
export async function withEntrySlot<T>(
  kind: SlotKind, userId: string, strategyName: string, trade: TradeConfig, symbol: string, side: Side, fn: () => Promise<T>
): Promise<T | null> {
  const prefix = `${kind}:${userId}:`;
  const key = `${prefix}${symbol}:${side}`;
  if (inFlight.has(key)) return null;
  // await 전에 등록하고 순번을 정해야 동시에 들어온 요청끼리 순서가 갈림
  let rank = 1;
  for (const [k, v] of inFlight) if (k.startsWith(prefix) && v.strategyName === strategyName) rank++;
  inFlight.set(key, { strategyName });
  try {
    const max = maxOpenOf(trade);
    if (max !== null && (await countOpen(kind, userId, strategyName)) + rank > max) return null;
    return await fn();
  } finally {
    inFlight.delete(key);
  }
}

// 자리가 찬 동안 매분 같은 로그가 쌓이지 않도록 (사용자·전략당 1시간에 1번)
const lastLogged = new Map<string, number>();
export function shouldLogSlotsFull(kind: SlotKind, userId: string, strategyName: string): boolean {
  const key = `${kind}:${userId}:${strategyName}`;
  if (Date.now() - (lastLogged.get(key) ?? 0) < 3_600_000) return false;
  lastLogged.set(key, Date.now());
  return true;
}
