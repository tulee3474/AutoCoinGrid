import crypto from 'crypto';
import { FEATURE_NAMES } from './features';

// 학습 데이터·판정 기록이 "지금 모델과 같은 기준"인지 확인하는 버전 값 (trainer·filter 공용)
// 입력값 정의 버전 — FEATURE_NAMES가 바뀌면 달라짐
export const FEATURE_VER = crypto.createHash('sha1').update(FEATURE_NAMES.join(',')).digest('hex').slice(0, 12);

// 전략 설정(진입 조건·매매 설정·방향) 해시 — 바뀌면 백테스트 결과(라벨)가 달라지므로 다른 데이터로 취급
export function strategyHash(s: { conditions: unknown; trade: unknown; side: string }): string {
  // 동시 보유 개수 제한은 코인별 거래 결과를 바꾸지 않음 → 바꿔도 학습 데이터를 다시 모으지 않도록 제외
  const { maxOpenPositions: _ignored, ...trade } = (s.trade ?? {}) as Record<string, unknown>;
  return crypto.createHash('sha1').update(JSON.stringify([s.conditions, trade, s.side])).digest('hex').slice(0, 16);
}

// 백테스트 규칙 버전 — 바뀌면 옛 규칙으로 만든 학습 표본은 다음 학습 때 다시 수집하고, AI 판정도 다시 채점
//   2: 그리드 도달 시 RSI 과열 청산(gridRsiSkipThreshold) 반영
//   3: 체결 밀림 비용 반영 (모든 거래의 순손익이 달라짐)
//   4: 그리드가 체결된 캔들에서는 종가가 새 익절가에 닿았을 때만 익절 (체결 전 가격으로 익절 처리하던 것 수정)
export const SIM_VER = 4;
export const simOutdated = (ver: number | null | undefined): boolean => (ver ?? 1) < SIM_VER;
