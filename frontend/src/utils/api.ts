import axios from 'axios';
import { StrategyConditions, TradeConfig, StrategyConfig, Side } from '../types';

const api = axios.create({ baseURL: '/api', timeout: 30000 });

// JWT 자동 첨부
api.interceptors.request.use(config => {
  const token = localStorage.getItem('token');
  if (token) config.headers.Authorization = `Bearer ${token}`;
  return config;
});

// 401 → 로그인 페이지로
api.interceptors.response.use(
  res => res,
  err => {
    if (err.response?.status === 401) {
      localStorage.removeItem('token');
      localStorage.removeItem('user');
      if (!window.location.pathname.startsWith('/login') && !window.location.pathname.startsWith('/admin')) {
        window.location.href = '/login';
      }
    }
    return Promise.reject(err);
  }
);

// ── 인증 ──────────────────────────────────────────────────────

export const register = (email: string, password: string) =>
  api.post('/auth/register', { email, password }).then(r => r.data as { token: string; user: AuthUser });

export const login = (email: string, password: string) =>
  api.post('/auth/login', { email, password }).then(r => r.data as { token: string; user: AuthUser });

export const getMe = () =>
  api.get('/auth/me').then(r => r.data as AuthUser);

export const saveApiKeys = (apiKey: string, apiSecret: string) =>
  api.put('/auth/api-keys', { apiKey, apiSecret }).then(r => r.data);

export const deleteApiKeys = () =>
  api.delete('/auth/api-keys').then(r => r.data);

// ── 관리자 ─────────────────────────────────────────────────────

const adminApi = axios.create({ baseURL: '/api', timeout: 30000 });
adminApi.interceptors.request.use(config => {
  const token = localStorage.getItem('adminToken');
  if (token) config.headers.Authorization = `Bearer ${token}`;
  return config;
});

export const adminLogin = (password: string) =>
  adminApi.post('/admin/login', { password }).then(r => r.data as { token: string });

export const getAdminStats = () =>
  adminApi.get('/admin/stats').then(r => r.data);

export const getAdminUsers = () =>
  adminApi.get('/admin/users').then(r => r.data as AdminUser[]);

export const getAdminUser = (userId: string) =>
  adminApi.get(`/admin/users/${userId}`).then(r => r.data);

export const deleteAdminUser = (userId: string) =>
  adminApi.delete(`/admin/users/${userId}`).then(r => r.data);

export const getAdminScanners = () =>
  adminApi.get('/admin/scanners').then(r => r.data as { paperUserIds: string[]; liveUserIds: string[] });

// 가상거래 허위 익절 점검·보정
export interface PaperAuditState {
  running: { done: number; total: number; startedAt: number } | null;
  error: string | null;
  report: {
    at: number; checked: number; legit: number; skipped: number;
    items: {
      id: string; email: string; strategyName: string; symbol: string; side: string;
      entryTime: number; exitTime: number; exitPrice: number; netUsdt: number;
      status: 'fixable' | 'open' | 'uncertain'; note?: string;
      fix?: { exitTime: number; exitPrice: number; exitReason: string; netUsdt: number };
    }[];
  } | null;
}
export const getPaperAudit = () => adminApi.get('/admin/paper-audit').then(r => r.data as PaperAuditState);
export const startPaperAudit = () => adminApi.post('/admin/paper-audit/start').then(r => r.data);
export const applyPaperAudit = (reportAt: number) =>
  adminApi.post('/admin/paper-audit/apply', { reportAt }).then(r => r.data as { fixed: number; skipped: number; deltaUsdt: number });

export const adminStartPaperScanner = (userId: string) =>
  adminApi.post(`/admin/scanners/paper/${userId}/start`).then(r => r.data);
export const adminStopPaperScanner = (userId: string) =>
  adminApi.post(`/admin/scanners/paper/${userId}/stop`).then(r => r.data);

export const adminStartLiveScanner = (userId: string) =>
  adminApi.post(`/admin/scanners/live/${userId}/start`).then(r => r.data);
export const adminStopLiveScanner = (userId: string) =>
  adminApi.post(`/admin/scanners/live/${userId}/stop`).then(r => r.data);

// ── 타입 ──────────────────────────────────────────────────────

export interface AuthUser {
  id: string;
  email: string;
  hasApiKeys: boolean;
}

export interface AdminUser {
  id: string;
  email: string;
  createdAt: string;
  hasApiKeys: boolean;
  strategies: number;
  livePositions: number;
  liveTrades: number;
  paperBalance: number | null;
  paperTotalAssets: number | null;
}

// ── 마켓 ──────────────────────────────────────────────────────

export const getTopTickers = () =>
  api.get('/market/tickers').then(r => r.data);

export const getKlines = (symbol: string, interval = '1h', limit = 200) =>
  api.get(`/market/klines/${symbol}`, { params: { interval, limit } }).then(r => r.data);

export const getIndicators = (symbol: string, interval = '1h') =>
  api.get(`/market/indicators/${symbol}`, { params: { interval } }).then(r => r.data);

export const scanMarket = (conditions: StrategyConditions, btcDominance: number) =>
  api.post('/market/scan', { conditions, btcDominance }).then(r => r.data);

export const getBtcDominance = () =>
  api.get('/market/dominance').then(r => r.data.dominance as number);

// ── 전략 ──────────────────────────────────────────────────────

export const getStrategies = () =>
  api.get('/strategy').then(r => r.data as StrategyConfig[]);

export const createStrategy = (s: Omit<StrategyConfig, 'id' | 'createdAt'>) =>
  api.post('/strategy', s).then(r => r.data as StrategyConfig);

export const updateStrategy = (id: string, s: Partial<StrategyConfig>) =>
  api.put(`/strategy/${id}`, s).then(r => r.data as StrategyConfig);

export const deleteStrategy = (id: string) =>
  api.delete(`/strategy/${id}`).then(r => r.data);

export const toggleStrategy = (id: string) =>
  api.post(`/strategy/${id}/toggle`).then(r => r.data as StrategyConfig);

// ── 백테스트 ─────────────────────────────────────────────────

export const runBacktest = (params: {
  symbol: string;
  interval: string;
  limit: number;
  conditions: StrategyConditions;
  trade: TradeConfig;
  side?: Side;
  btcDominance?: number;
}) => api.post('/backtest/run', params).then(r => r.data);

// 전략 성과 자동 검증 (전체 알트코인 백테스트 → 집계)
// 몇 분 걸려 서버 작업으로 돌리고 2초마다 진행률을 조회 — 요청 하나로 기다리면 시간 제한에 걸림
export async function validateStrategy(
  params: { conditions: StrategyConditions; trade: TradeConfig; side?: Side },
  onProgress?: (done: number, total: number) => void,
) {
  const { jobId } = (await api.post('/backtest/validate', params)).data as { jobId: string };
  for (let misses = 0; ; ) {
    await new Promise(r => setTimeout(r, 2000));
    let j: { status: 'running' | 'done' | 'error'; done: number; total: number; result?: any; error?: string };
    try {
      j = (await api.get(`/backtest/validate/${jobId}`)).data;
      misses = 0;
    } catch (e: any) {
      if (e.response?.status === 404) throw new Error('서버가 다시 시작돼 검증이 중단됐습니다. 다시 눌러주세요.');
      if (++misses >= 15) throw e;   // 잠깐의 연결 끊김은 넘기고 계속 조회
      continue;
    }
    if (j.status === 'done') return j.result;
    if (j.status === 'error') throw new Error(j.error ?? '검증 실패');
    onProgress?.(j.done, j.total);
  }
}

// 백테스트 예측치 vs 실제 거래 로그 집계 비교용 — 전략의 conditions/trade/side + 실제 통계를 함께 반환
export const getStrategyComparisonActual = (strategyId: string, type: 'live' | 'paper') =>
  api.get(`/strategy/${strategyId}/comparison`, { params: { type } }).then(r => r.data as {
    id: string; name: string; side: Side;
    conditions: StrategyConditions; trade: TradeConfig;
    type: 'live' | 'paper';
    actual: { trades: number; winRate: number; avgProfitPct: number; avgLossPct: number; expectedValuePct: number };
    actualUsd?: import('../types').UsdStats;   // 금액 기준 (실거래 순손익 / 가상 가격 손익)
    liveExtra: {
      gross: { trades: number; winRate: number; avgProfitPct: number; avgLossPct: number; expectedValuePct: number };
      avgCostPct: number;      // 건당 평균 펀딩피+수수료 (증거금 대비 %, 음수=비용)
      unsyncedTrades: number;  // 펀딩피·수수료 미반영 로그 수
    } | null;
  });

export const runMultiBacktest = (params: {
  symbols: string[];
  interval: string;
  limit: number;
  conditions: StrategyConditions;
  trade: TradeConfig;
}) => api.post('/backtest/multi', params).then(r => r.data);

// ── 가상 지갑 (Paper Trading) ─────────────────────────────────

export const getPaperWallet = () =>
  api.get('/paper/wallet').then(r => r.data);

export const getPaperPositions = () =>
  api.get('/paper/positions').then(r => r.data);

export const getPaperLogs = (limit = 50) =>
  api.get('/paper/logs', { params: { limit } }).then(r => r.data);

export const resetPaperWallet = () =>
  api.post('/paper/reset').then(r => r.data);

export const closePaperPosition = (id: string) =>
  api.delete(`/paper/positions/${id}`).then(r => r.data);

export const extendPaperPosition = (id: string) =>
  api.patch(`/paper/positions/${id}/extend`).then(r => r.data);

export const getPaperScannerStatus = () =>
  api.get('/paper/scanner/status').then(r => r.data);

export const startPaperScanner = () =>
  api.post('/paper/scanner/start').then(r => r.data);

export const stopPaperScanner = () =>
  api.post('/paper/scanner/stop').then(r => r.data);

// ── 역사적 BTC 도미넌스 데이터 ───────────────────────────────

export const getBtcDomDataInfo = () =>
  api.get('/data/btc-dominance').then(r => r.data);

export const getBtcDomRawCSV = () =>
  api.get('/data/btc-dominance/raw').then(r => r.data.content as string);

// 관리자 전용 (adminApi 사용)
export const uploadBtcDomCSV = (csv: string) =>
  adminApi.post('/data/btc-dominance', { csv }).then(r => r.data);

export const deleteBtcDomData = () =>
  adminApi.delete('/data/btc-dominance').then(r => r.data);

export const fetchBtcDomFromCoinGecko = (days = 365) =>
  adminApi.post('/data/btc-dominance/fetch', null, { params: { days }, timeout: 60_000 }).then(r => r.data);

// ── 실제 거래 (Live Trading) ──────────────────────────────────

export const getLiveStatus = () =>
  api.get('/live/status').then(r => r.data as { running: boolean; stopping: boolean; openCount: number; totalTrades: number });

export const startLiveScanner = () =>
  api.post('/live/start').then(r => r.data);

export const stopLiveScanner = () =>
  api.post('/live/stop').then(r => r.data);

export const forceStopLiveScanner = () =>
  api.post('/live/force-stop').then(r => r.data);

export const getLivePositions = () =>
  api.get('/live/positions').then(r => r.data as LivePosition[]);

export const getLiveLogs = (limit = 50) =>
  api.get('/live/logs', { params: { limit } }).then(r => r.data as LiveTradeLog[]);

export const getLiveScanLog = () =>
  api.get('/live/scan-log').then(r => r.data as ScanLogEntry[]);

export const getLiveStats = () =>
  api.get('/live/stats').then(r => r.data as LiveStats);

export interface LiveStats {
  totalTrades: number;
  totalPnlUsdt: number;     // 순손익 (가격 손익 + 펀딩피 + 수수료)
  grossPnlUsdt: number;     // 가격 손익만
  totalFundingFee: number;
  totalCommission: number;
  unsyncedTrades: number;   // 펀딩피·수수료가 아직 반영 안 된 로그 수
  winRate: number;
}

export const getLiveStrategyStats = () =>
  api.get('/live/strategy-stats').then(r => r.data as Record<string, { winRate: number; trades: number }>);

export interface LiveAccountInfo {
  totalWalletBalance:    number;
  availableBalance:      number;
  totalUnrealizedProfit: number;
  totalMarginBalance:    number;
}

// 원금 점검: 지갑 잔고 − 청산 거래 순손익 − 보유 중 포지션이 이미 낸 펀딩·수수료 (입출금이 없으면 일정)
export interface LiveReconcile {
  walletBalance: number; closedNet: number; closedTrades: number;
  openFunding: number; openCommission: number; openPositions: number;
  perPosition: { symbol: string; side: string; openedAt: number; funding: number; commission: number }[];
  principal: number; unsyncedTrades: number;
}
export const getLiveReconcile = () => api.get('/live/reconcile', { timeout: 60_000 }).then(r => r.data as LiveReconcile);

export const getLiveAccount = () =>
  api.get('/live/account').then(r => r.data as LiveAccountInfo);

export const getPaperStrategyStats = () =>
  api.get('/paper/strategy-stats').then(r => r.data as Record<string, { winRate: number; trades: number }>);

export const closeLivePosition = (symbol: string, side: Side = 'SHORT') =>
  api.delete(`/live/position/${symbol}?side=${side}`).then(r => r.data);

export const extendLivePosition = (symbol: string, side: Side = 'SHORT') =>
  api.patch(`/live/position/${symbol}/extend?side=${side}`).then(r => r.data);

export const clearLiveLogs = () =>
  api.delete('/live/logs').then(r => r.data);

export const editLiveLog = (id: string, patch: { exitPrice?: number; exitReason?: string; pnlPct?: number; pnlUsdt?: number }) =>
  api.patch(`/live/logs/${id}`, patch).then(r => r.data);

export const clearPaperLogs = () =>
  api.delete('/paper/logs').then(r => r.data);

export interface LivePosition {
  id: string;
  symbol: string;
  side: string;
  qty: number;
  entryPrice: number;
  avgEntryPrice: number;
  gridsFilled: number;
  gridPrices: number[];
  currentPrice: number;
  takeProfitPrice: number;
  stopLossPrice: number;
  tpOrderId: string | null;  // null = 스캐너 가격 모니터링 관리
  slOrderId: string | null;
  entryAmountUsdt: number;
  leverage: number;
  pnlPct: number;
  pnlUsdt: number;
  liquidationPrice: number | null;
  openedAt: string;
  expiresAt: string;
  strategyName: string;
}

export interface LiveTradeLog {
  id: string;
  symbol: string;
  side: string;
  entryTime: string;
  exitTime: string;
  entryPrice: number;
  exitPrice: number;
  pnlPct: number;
  pnlUsdt: number;
  exitReason: 'takeProfit' | 'stopLoss' | 'timeout' | 'manual' | 'signalReversal' | 'rsiOverheat';
  entryAmountUsdt: number;
  leverage: number;
  strategyName: string;
  fundingFee: number;   // 펀딩피 합계 (음수=지불)
  commission: number;   // 수수료 합계 (음수)
  feesSynced: boolean;  // 바이낸스 income으로 위 두 값이 채워졌는지
}

export interface PaperTradeLog {
  id: string;
  symbol: string;
  side: string;
  entryTime: string;
  exitTime: string;
  entryPrice: number;
  exitPrice: number;
  pnlPct: number;
  pnlUsdt: number;
  exitReason: 'takeProfit' | 'stopLoss' | 'timeout' | 'manual' | 'signalReversal' | 'rsiOverheat';
  entryAmountUsdt: number;
  leverage: number;
  strategyName: string;
  fundingFee?: number;
  commission?: number;
  slippage?: number;   // 체결 밀림 비용 (음수, 도입 전 거래는 0)
  feesSynced?: boolean;
  feesEstimated?: boolean;
}

export interface PaginatedLogs<T> {
  logs: T[];
  total: number;
  page: number;
  pageSize: number;
  strategyNames: string[];
}

export const getPaperLogsPage = (page: number, pageSize: number, strategyName?: string) =>
  api.get('/paper/logs/all', { params: { page, pageSize, strategyName } })
    .then(r => r.data as PaginatedLogs<PaperTradeLog>);

export const getLiveLogsPage = (page: number, pageSize: number, strategyName?: string) =>
  api.get('/live/logs/all', { params: { page, pageSize, strategyName } })
    .then(r => r.data as PaginatedLogs<LiveTradeLog>);

export interface ScanLogEntry {
  time: number;
  message: string;
  type: 'info' | 'signal' | 'close' | 'error';
}

// ── 전략 프리셋 ───────────────────────────────────────────────

export const getPresets = () =>
  api.get('/presets').then(r => r.data as { default: AdminPreset | null; recommended: AdminPreset[] });

export const adminCreatePreset = (data: Omit<AdminPreset, 'id' | 'createdAt' | 'updatedAt'>) =>
  adminApi.post('/presets', data).then(r => r.data as AdminPreset);

export const adminUpdatePreset = (id: string, data: Partial<Omit<AdminPreset, 'id'>>) =>
  adminApi.put(`/presets/${id}`, data).then(r => r.data as AdminPreset);

export const adminDeletePreset = (id: string) =>
  adminApi.delete(`/presets/${id}`).then(r => r.data);

export interface AdminPreset {
  id: string;
  type: 'default' | 'recommended';
  name: string;
  side: Side;
  conditions: import('../types').StrategyConditions;
  trade: import('../types').TradeConfig;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

// ── AI 진입 필터 ──────────────────────────────────────────────
export interface MlPnlStats { winRate: number; avgProfitPct: number; avgLossPct: number; expectedValuePct: number }
export interface MlThresholdRow { threshold: number; keptPct: number; trades: number; stats: MlPnlStats; sumPct: number; sumBasePct?: number; evBasePct?: number }
export type MlTarget = 'profit' | 'avoidLoss' | 'avoidLossUsd';
export interface MlFilterInfo {
  target?: MlTarget;     // 없으면 profit (옛 모델)
  applyPaper: boolean;   // 가상 지갑에 적용
  applyLive: boolean;    // 실제 거래에 적용
  threshold: number;
  trainedAt: number;
  days: number;
  stale: boolean;      // 학습 후 전략 설정이 바뀜 → 재학습 권장
  outdated: boolean;   // 서버 업데이트로 모델 형식이 바뀜 → 재학습 필요 (그 전까지 자동으로 꺼짐)
  metrics: {
    samples: number; trainSamples: number; testSamples: number; testFrom: number; auc: number;
    baseline: { trades: number; stats: MlPnlStats; sumPct: number; sumBasePct?: number; evBasePct?: number };
    table: MlThresholdRow[];
    recommended: number | null;
    importance: { name: string; label: string; pct: number }[];
    coins: number; coinsFailed: number;
    sources?: { backtest: number; live: number; liveReplaced: number; liveWeight: number; decision?: number; decisionReplaced?: number; liveRealtime?: number };
    liveTest?: { samples: number; auc: number | null };
    dataFrom?: number; dataTo?: number;
    lossCutPct?: number; labelPosPct?: number;
    params?: { depth: number; minLeaf: number; lr: number; trees: number; subsample?: number; colsample?: number; lambda?: number };
    search?: { depth: number; minLeaf: number; lr: number; trees: number; auc: number; subsample?: number; colsample?: number; lambda?: number; aucStd?: number }[];
    searchMode?: 'quick' | 'thorough';
    recommendBasis?: 'usd';
    // 시기별 반복 검증 (없으면 도입 전 모델)
    walkForward?: { auc: number; lo: number; hi: number; folds: { from: number; n: number; bad: number; auc: number }[] } | null;
    issues?: string[];   // 추천하지 않는 이유
    missingPct?: Record<string, number>;
  };
}
export interface MlJobInfo { status: 'running' | 'done' | 'error'; phase: string; done: number; total: number; startedAt: number; mode?: 'manual' | 'auto'; error?: string }
interface MlSourceInfo { count: number; from: number | null; to: number | null }
export interface MlDataInfo {
  state: {
    collectedFrom: number; collectedUntil: number; includeLive: boolean; includeDecisions?: boolean; liveWeight: number; target?: MlTarget; searchMode?: 'quick' | 'thorough';
    autoUpdate: boolean; autoEveryDays: number;
    lastCollect?: { at: number; coins: number; failed: number; added: number };
    lastAuto?: { at: number; ok: boolean; message: string };
  } | null;
  backtest: MlSourceInfo;
  live: MlSourceInfo;
  liveTradesAvailable: number;
  configChanged: boolean;
  featureChanged: boolean;
}
export interface MlTrainOptions { days: number; reset?: boolean; includeLive?: boolean; includeDecisions?: boolean; liveWeight?: number; target?: MlTarget; searchMode?: 'quick' | 'thorough' }
export interface MlSkewFeature {
  name: string; label: string; pairs: number; meanLive: number; meanTrain: number; meanAbsDiff: number;
  stdDiff: number; corr: number | null; missingLive: number; missingTrain: number;
}
export interface MlSkewReport { decisions: number; comparable: number; matched: number; features: MlSkewFeature[] }
export const getMlSkew = (strategyId: string) =>
  api.get(`/ml/${strategyId}/skew`, { timeout: 120_000 }).then(r => r.data as MlSkewReport);

export const getMlFilter = (strategyId: string) =>
  api.get(`/ml/${strategyId}`).then(r => r.data as { filter: MlFilterInfo | null; data: MlDataInfo; job: MlJobInfo | null });
export const trainMlFilter = (strategyId: string, opts: MlTrainOptions) =>
  api.post(`/ml/${strategyId}/train`, opts).then(r => r.data as { job: MlJobInfo });
export const downloadMlSamples = async (strategyId: string) => {
  const r = await api.get(`/ml/${strategyId}/samples.csv`, { responseType: 'blob', timeout: 120_000 });
  const url = URL.createObjectURL(r.data as Blob);
  const a = document.createElement('a');
  a.href = url; a.download = `ml_samples_${strategyId.slice(0, 8)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
};
// ── AI 판정 기록 (실전 검증) ──
export interface MlDecisionRow {
  id: string; target: 'paper' | 'live'; symbol: string; side: string; decidedAt: number; price: number;
  prob: number; threshold: number; pass: boolean; mlTarget: MlTarget; lossCutPct: number | null; modelTrainedAt: number;
  evalStatus: 'pending' | 'done' | 'unresolved'; evalAt: number | null;
  simExitPrice: number | null; simExitTime: number | null; simExitReason: 'takeProfit' | 'stopLoss' | 'timeout' | 'rsiOverheat' | null;
  simGrids: number | null; simNetPnlPct: number | null; simGrossPnlPct: number | null;
  good: boolean | null; correct: boolean | null;
  skipReason: string | null;   // 'holding' = 이미 보유 중이라 어차피 진입 안 했던 판정
  actual: { status: 'open' | 'closed'; entryPrice: number; netPnlPct: number | null; exitReason: string | null } | null;   // 판정 직후 실제 진입
}
export interface MlDecisionGroup { total: number; evaluated: number; correct: number; goodCount: number; sumNetPct: number; avgNetPct: number }
export interface MlDecisionSummary {
  total: number; pending: number; unresolved: number;
  blocked: MlDecisionGroup; passed: MlDecisionGroup;
  aiEffectSumPct: number; auc: number | null;
  skipped: number;   // 통계에서 뺀 보유 중 중복 판정 수
}
export const getMlDecisions = (strategyId: string, target: 'all' | 'paper' | 'live', showSkipped = false) =>
  api.get(`/ml/${strategyId}/decisions`, { params: { target, showSkipped: showSkipped ? '1' : '0' } }).then(r => r.data as { summary: MlDecisionSummary; rows: MlDecisionRow[] });
export const evaluateMlDecisions = (strategyId: string) =>
  api.post(`/ml/${strategyId}/decisions/evaluate`, {}, { timeout: 300_000 }).then(r => r.data as { done: number; unresolved: number; pending: number });
export const downloadMlDecisions = async (strategyId: string) => {
  const r = await api.get(`/ml/${strategyId}/decisions.csv`, { responseType: 'blob', timeout: 120_000 });
  const url = URL.createObjectURL(r.data as Blob);
  const a = document.createElement('a');
  a.href = url; a.download = `ml_decisions_${strategyId.slice(0, 8)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
};
export const updateMlFilter = (strategyId: string, patch: { applyPaper?: boolean; applyLive?: boolean; threshold?: number; autoUpdate?: boolean }) =>
  api.patch(`/ml/${strategyId}`, patch).then(r => r.data as { filter: MlFilterInfo });
export const deleteMlFilter = (strategyId: string) =>
  api.delete(`/ml/${strategyId}`).then(r => r.data);

// ── 펀딩 비용 필터 사후 점검: 전략의 과거 거래마다 진입 시각의 하루 펀딩 비용 ──
export interface FundingWhatIfTrade {
  symbol: string; entryTime: number; exitTime: number; exitReason: string;
  netUsdt: number; netPct: number; fundingUsdt: number | null;   // 실거래: 순손익(펀딩·수수료 포함) / 가상: 가격 손익
  costPerDayPct: number | null; ratePct: number | null; intervalH: number | null;   // null = 펀딩 이력 없음
}
export const getFundingWhatIf = (strategyId: string, source: 'live' | 'paper', days: number) =>
  api.post('/backtest/funding-whatif', { strategyId, source, days }, { timeout: 600_000 })
    .then(r => r.data as { source: string; days: number; side: string; trades: FundingWhatIfTrade[]; symbolsFailed: number });

// ── AI 필터 데이터 삭제 (설정·코드가 잘못됐던 기간의 기록 정리) ──
export const deleteMlDecisions = (strategyId: string, opts: { before?: number; target?: 'all' | 'paper' | 'live' }) =>
  api.delete(`/ml/${strategyId}/decisions`, { params: { before: opts.before, target: opts.target === 'all' ? undefined : opts.target } })
    .then(r => r.data as { deleted: number });
export const deleteMlDecision = (strategyId: string, decisionId: string) =>
  api.delete(`/ml/${strategyId}/decisions/${decisionId}`).then(r => r.data as { deleted: number });
export const deleteMlData = (strategyId: string) =>
  api.delete(`/ml/${strategyId}/data`).then(r => r.data as { deleted: number });
