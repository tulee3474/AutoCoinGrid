export interface Kline {
  openTime: number;
  open: number;
  high: number;
  close: number;
  low: number;
  volume: number;
  closeTime: number;
  takerBuyVolume?: number;   // 시장가 매수 체결량 (바이낸스 kline 10번째 값)
}

export interface StrategyConditions {
  rsi: { min: number; max: number; period: number; timeframe: string };
  priceChange24h: { min: number; max: number };
  priceChangeTimeframe: '1h' | '4h' | '24h';   // 가격 변화 기준 시간
  btcDominanceMax: number;   // 현재 비활성 (주석 처리)
  minListingDays?: number | null;  // null/0/미설정 = 비활성, 숫자 = 선물 상장일 기준 이 일수 미만이면 제외
  noRecentCrash?: { days: number; dropPct: number } | null;  // null/미설정 = 비활성. 최근 days일 내 일봉 기준 dropPct% 이상 급락한 적 있으면 제외
  // null/미설정 = 비활성. BTC 자체의 지정 기간 변동률이 [min, max] 범위 밖이면 이 전략은 이번 스캔에서
  // 신규 진입을 전부 건너뜀(시장 전체가 트렌드로 움직이는 구간에 개별 코인 평균회귀 베팅을 막기 위함).
  // min/max에 자유롭게 음수/양수를 넣을 수 있어 롱/숏 어느 쪽에도(예: 숏은 max만 낮게, 롱은 min만 높게) 적용 가능
  btcChangeFilter?: { timeframe: '1h' | '4h' | '24h'; min: number; max: number } | null;
  // null/미설정 = 100(전체 사용). 유동성 통과 코인 중 24h 거래량 상위 N%만 후보로 스캔·검증
  candidateTopPct?: number | null;
  // null/미설정 = 비활성. 하루 펀딩 비용(명목가치 대비 %)이 이 값보다 크면 진입 안 함 — services/fundingFilter.ts
  // (숏: 펀딩비 마이너스가 비용 / 롱: 플러스가 비용. 정산 간격이 달라도 하루치로 환산해 비교)
  maxFundingCostPerDay?: number | null;
  // null/미설정 = 비활성. 24시간 고점(롱은 저점) 대비 이 % 이상 되돌린 코인만 진입
  // (숏: 고점에서 하락 — 급등이 꺾인 뒤 진입 / 롱: 저점에서 반등). services/indicator.ts pullbackPass
  minPullback24hPct?: number | null;
  // 하위 호환성 유지
  priceAboveMa200?: boolean;
}

export interface TradeConfig {
  leverage: number;
  entryAmountUsdt: number;
  gridEnabled?: boolean;  // false = 그리드 없음 (단순 숏)
  gridLevels: number;
  gridSpacing: number;
  takeProfitPct: number;
  stopLossPct: number;
  maxDurationHours: number | null;  // null = 타임아웃 없음
  rsiExitThreshold: number | null;  // null = 비활성, 숫자 = RSI가 이 값 미만이면 조기 청산
  reEntryCooldownHours?: number | null;  // null/0/미설정 = 비활성, 숫자 = 청산 후 해당 심볼 재진입 금지 시간 (하위 호환용 — win/loss 개별 설정이 없을 때 폴백)
  reEntryCooldownWinHours?: number | null;   // null/0/미설정 = reEntryCooldownHours로 폴백. 이전 청산이 수익이었을 때 재진입 금지 시간
  reEntryCooldownLossHours?: number | null;  // null/0/미설정 = reEntryCooldownHours로 폴백. 이전 청산이 손실이었을 때 재진입 금지 시간 (blockLossSymbols가 true면 무시됨)
  maxOpenPositions?: number | null;  // null/0/미설정 = 제한 없음. 이 전략이 동시에 들고 있을 수 있는 포지션 수 (그리드 추가분은 안 셈) — 실거래·가상 스캐너에만 적용
  blockLossSymbols?: boolean;  // true면 해당 심볼에서 손실이 한 번이라도 발생한 적 있으면 이후 영구 재진입 금지 (쿨다운 무시)
  gridRsiSkipThreshold?: number | null;  // null/미설정 = 비활성, 숫자 = 그리드 체결 시점 RSI가 이 값 이상이면 그리드 포기 + 즉시 전체 청산
  liquidationSafetyPct?: number | null;  // null/미설정 = 기본 99 사용. 실제(또는 추정) 청산가까지 거리의 이 %지점에 안전 손절 설정, 이보다 먼 그리드 레벨은 등록하지 않음
}

export type Side = 'LONG' | 'SHORT';

export interface StrategyConfig {
  id: string;
  name: string;
  enabled: boolean;
  side: Side;
  coins: string[];
  conditions: StrategyConditions;
  trade: TradeConfig;
  createdAt: number;
  mlFilter?: unknown;   // AI 진입 필터 상태 (services/ml/trainer.ts MlFilterState) — 스캐너가 진입 직전 판정에 사용
}

export interface MarketSnapshot {
  symbol: string;
  price: number;
  change24h: number;
  volume24h: number;
  rsi14: number;
  volumeRatio: number;
  aboveMa200: boolean;
  aboveBB: boolean;
  signalScore: number;
}

export interface BacktestTrade {
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  exitPrice: number;
  avgEntryPrice: number;
  pnlPct: number;
  pnlUsdt: number;
  exitReason: 'takeProfit' | 'stopLoss' | 'timeout' | 'rsiOverheat';   // rsiOverheat = 그리드 도달 시 RSI 과열로 전체 청산
  gridsFilled: number;
  // 순손익 (펀딩피·수수료 반영) — pnlPct와 같은 기준(투입 증거금 합계 대비 %)
  commissionUsdt: number;        // 음수 (진입·그리드·청산 전부 시장가 수수료)
  slippageUsdt: number;          // 음수 (체결 밀림 — 계산된 가격보다 불리하게 체결되는 비용, backtest.ts SLIPPAGE_*)
  fundingUsdt: number;           // 음수=지불, fundingMissing이면 0
  fundingMissing: boolean;       // 과거 펀딩비 조회 실패/생략으로 펀딩피 미반영
  netPnlUsdt: number;
  netPnlPct: number;
}

// 승률/평균손익/EV 묶음 — 가격 기준과 순손익 기준을 같은 형태로 계산
export interface PnlStats {
  winRate: number;
  avgProfitPct: number;
  avgLossPct: number;
  expectedValuePct: number;
}

// 금액 기준 통계 — % EV는 거래마다 증거금이 달라(그리드 체결 시 2~3배) 손절 손실의 무게를 과소평가함.
// evOnBasePct = 거래당 평균 순손익 ÷ 기본 진입금 × 100 (진입금 $100이면 거래당 평균 $와 같은 숫자)
export interface UsdStats {
  trades: number;
  totalUsdt: number;     // 순손익 합계 ($)
  avgUsdt: number;       // 거래당 평균 순손익 ($)
  evOnBasePct: number;   // 금액 기준 EV (기본 진입금 대비 %)
}

export interface BacktestResult {
  symbol: string;
  timeframe: string;
  totalTrades: number;
  winningTrades: number;
  losingTrades: number;
  winRate: number;
  avgProfitPct: number;
  avgLossPct: number;
  expectedValuePct: number;
  maxDrawdownPct: number;
  totalPnlPct: number;
  // 순손익(펀딩피·수수료 반영) 기준 통계 — 위 winRate/avg*/expectedValuePct는 가격 기준
  net: PnlStats;
  avgCommissionPct: number;      // 거래당 평균 수수료 (증거금 대비 %, 음수)
  avgSlippagePct: number;        // 거래당 평균 체결 밀림 (증거금 대비 %, 음수)
  avgFundingPct: number;         // 거래당 평균 펀딩피 (증거금 대비 %, 음수=지불, 반영된 거래만)
  fundingMissingTrades: number;
  usd: UsdStats;                 // 금액 기준 (그리드로 증거금이 커진 손실 거래의 무게까지 반영)
  trades: BacktestTrade[];
  equityCurve: { time: number; equity: number }[];   // 순손익 누적
}

export interface Position {
  id: string;
  symbol: string;
  side: 'SHORT';
  leverage: number;
  entryPrice: number;
  markPrice: number;
  quantity: number;
  notionalUsdt: number;
  unrealizedPnl: number;
  unrealizedPnlPct: number;
  gridOrders: GridOrder[];
  openedAt: number;
  strategyId: string;
}

export interface GridOrder {
  level: number;
  price: number;
  quantity: number;
  status: 'pending' | 'open' | 'filled' | 'cancelled';
  orderId?: string;
}
