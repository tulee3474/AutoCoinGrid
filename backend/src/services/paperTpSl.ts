import { Kline, Side } from '../types';

// ── 가상거래 TP/SL 소급 감지 시작 시각 ─────────────────────────────
// 60초 폴링 사이에 놓친 TP/SL을 캔들 고가/저가로 다시 확인할 때, 어느 캔들부터 봐도 되는지 계산.
// 그리드가 체결되면 평균단가와 함께 TP/SL이 바뀌므로, 체결 "전" 캔들을 새 TP/SL과 비교하면
// 실제로는 닿은 적 없는 가격에 익절한 것으로 기록됨.
//   · 이전에는 그리드 가격에 닿은 캔들을 못 찾으면 진입 시각부터 검사했음 → 캔들은 90초 캐시라 방금 체결된
//     고점이 아직 없거나, 진입한 그 캔들 안에서 체결되면(캔들 시작이 진입보다 앞이라 목록에서 빠짐) 허위 익절 발생
//   · 이제 기록된 체결 시각을 기준으로 하고, 체결 시점을 알 수 없으면 과거 캔들을 아예 보지 않음(실시간 가격으로만 판정)
export function tpSlEffectiveFrom(p: {
  openedAt: number;
  gridsFilled: number;
  lastGridPrice: number | null;   // 마지막으로 체결된 그리드 가격
  lastFillTime: number | null;    // 그 체결이 기록된 시각 (체결 이력이 없는 예전 포지션은 null)
  klines: Kline[];                // 진입 이후 캔들
  side: Side;
  now: number;
}): number {
  if (p.gridsFilled <= 0) return p.openedAt;
  const touch = p.lastGridPrice === null ? undefined
    : p.klines.find(k => (p.side === 'SHORT' ? k.high >= p.lastGridPrice! : k.low <= p.lastGridPrice!));
  // 가격이 먼저 닿았어도 잔고 부족 등으로 체결이 늦었을 수 있음 → 둘 중 늦은 쪽
  if (p.lastFillTime !== null) return Math.max(p.lastFillTime, touch?.closeTime ?? 0);
  return touch?.closeTime ?? p.now;
}
