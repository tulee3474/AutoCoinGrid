import { useState, useEffect, useRef } from 'react';
import FundingWhatIf from './FundingWhatIf';
import { useSearchParams, useNavigate, Link } from 'react-router-dom';
import { useStore } from '../store';
import { createStrategy, updateStrategy, getStrategies, deleteStrategy, toggleStrategy, validateStrategy, runBacktest, getPresets, AdminPreset } from '../utils/api';
import { ValidationResult, BacktestResult, StrategyConditions, TradeConfig, Side, mirrorConditionsForSide, mirrorTradeForSide, DEFAULT_CANDIDATE_TOP_PCT, FULL_CANDIDATE_TOP_PCT, OPTIONAL_CONDITIONS_OFF, OPTIONAL_TRADE_OFF, pullbackLabel } from '../types';
import { fmtDate } from '../utils/datetime';
import { netStatsOf, costSummary } from '../utils/netPnl';
import MoneyEv, { headlineEv } from './MoneyEv';

// ── 공통 입력 ────────────────────────────────────────────────

type EmptyTracker = React.MutableRefObject<Set<string>>;

function NumberInput({ label, value, onChange, fieldId, emptyTracker, min, max, unit = '' }: {
  label: string; value: number; onChange: (v: number) => void;
  fieldId?: string; emptyTracker?: EmptyTracker;
  min?: number; max?: number; unit?: string;
}) {
  const [raw, setRaw] = useState(() => isNaN(value) ? '' : String(value));

  useEffect(() => {
    const str = isNaN(value) ? '' : String(value);
    setRaw(str);
    if (fieldId && emptyTracker && !isNaN(value)) emptyTracker.current.delete(fieldId);
  }, [value]);

  useEffect(() => {
    return () => { if (fieldId && emptyTracker) emptyTracker.current.delete(fieldId); };
  }, []);

  const mark = (empty: boolean) => {
    if (!fieldId || !emptyTracker) return;
    if (empty) emptyTracker.current.add(fieldId);
    else emptyTracker.current.delete(fieldId);
  };

  return (
    <div>
      {label && <label className="label">{label}</label>}
      <div className="flex items-center gap-2">
        <input
          type="text" inputMode="decimal"
          className={`input ${raw === '' ? 'border-down/50 focus:border-down/70' : ''}`}
          value={raw} placeholder="숫자 입력"
          onChange={e => {
            const v = e.target.value;
            if (v === '' || /^-?\d*\.?\d*$/.test(v)) {
              setRaw(v);
              mark(v === '');
              if (v !== '') { const n = parseFloat(v); if (!isNaN(n)) onChange(n); }
            }
          }}
          onBlur={() => {
            if (raw === '') return;
            const n = parseFloat(raw);
            if (isNaN(n)) { setRaw(isNaN(value) ? '' : String(value)); mark(false); }
            else {
              let c = n;
              if (min !== undefined) c = Math.max(min, c);
              if (max !== undefined) c = Math.min(max, c);
              setRaw(String(c)); onChange(c); mark(false);
            }
          }}
        />
        {unit && <span className="text-xs text-gray-400 flex-shrink-0">{unit}</span>}
      </div>
    </div>
  );
}

function RangeInput({ label, minVal, maxVal, unit = '', onMinChange, onMaxChange, fieldIdMin, fieldIdMax, emptyTracker }: {
  label: string; minVal: number; maxVal: number;
  unit?: string;
  onMinChange: (v: number) => void; onMaxChange: (v: number) => void;
  fieldIdMin?: string; fieldIdMax?: string; emptyTracker?: EmptyTracker;
}) {
  const [rawMin, setRawMin] = useState(() => isNaN(minVal) ? '' : String(minVal));
  const [rawMax, setRawMax] = useState(() => isNaN(maxVal) ? '' : String(maxVal));

  useEffect(() => { setRawMin(isNaN(minVal) ? '' : String(minVal)); if (fieldIdMin && emptyTracker && !isNaN(minVal)) emptyTracker.current.delete(fieldIdMin); }, [minVal]);
  useEffect(() => { setRawMax(isNaN(maxVal) ? '' : String(maxVal)); if (fieldIdMax && emptyTracker && !isNaN(maxVal)) emptyTracker.current.delete(fieldIdMax); }, [maxVal]);

  useEffect(() => {
    return () => {
      if (emptyTracker) {
        if (fieldIdMin) emptyTracker.current.delete(fieldIdMin);
        if (fieldIdMax) emptyTracker.current.delete(fieldIdMax);
      }
    };
  }, []);

  const mark = (id: string | undefined, empty: boolean) => {
    if (!id || !emptyTracker) return;
    if (empty) emptyTracker.current.add(id); else emptyTracker.current.delete(id);
  };

  const makeHandlers = (
    raw: string, setRaw: (v: string) => void,
    fid: string | undefined, parentVal: number, onChg: (v: number) => void
  ) => ({
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => {
      const v = e.target.value;
      if (v === '' || /^-?\d*\.?\d*$/.test(v)) {
        setRaw(v); mark(fid, v === '');
        if (v !== '') { const n = parseFloat(v); if (!isNaN(n)) onChg(n); }
      }
    },
    onBlur: () => {
      if (raw === '') return;
      const n = parseFloat(raw);
      if (isNaN(n)) { setRaw(isNaN(parentVal) ? '' : String(parentVal)); mark(fid, false); }
      else { setRaw(String(n)); onChg(n); mark(fid, false); }
    }
  });

  const minHandlers = makeHandlers(rawMin, setRawMin, fieldIdMin, minVal, onMinChange);
  const maxHandlers = makeHandlers(rawMax, setRawMax, fieldIdMax, maxVal, onMaxChange);

  return (
    <div>
      <label className="label">{label}</label>
      <div className="flex items-center gap-2">
        <input type="text" inputMode="decimal"
          className={`input ${rawMin === '' ? 'border-down/50 focus:border-down/70' : ''}`}
          value={rawMin} placeholder="숫자 입력"
          onChange={minHandlers.onChange} onBlur={minHandlers.onBlur} />
        <span className="text-gray-500 text-sm flex-shrink-0">~</span>
        <input type="text" inputMode="decimal"
          className={`input ${rawMax === '' ? 'border-down/50 focus:border-down/70' : ''}`}
          value={rawMax} placeholder="숫자 입력"
          onChange={maxHandlers.onChange} onBlur={maxHandlers.onBlur} />
        {unit && <span className="text-xs text-gray-400 flex-shrink-0">{unit}</span>}
      </div>
    </div>
  );
}

// ── 코인 상세 모달 ────────────────────────────────────────────

function CoinDetailModal({
  symbol, conditions, trade, side, onClose
}: {
  symbol: string;
  conditions: StrategyConditions;
  trade: TradeConfig;
  side: Side;
  onClose: () => void;
}) {
  const [result, setResult] = useState<BacktestResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    runBacktest({
      symbol: symbol.endsWith('USDT') ? symbol : symbol + 'USDT',
      interval: conditions.rsi.timeframe,
      limit: 1500,
      conditions,
      trade,
      side,
      btcDominance: 50
    })
      .then(setResult)
      .catch(e => setError(e.response?.data?.error ?? e.message))
      .finally(() => setLoading(false));
  }, [symbol]);

  const modalNet = result ? netStatsOf(result) : null;
  const isPositiveEV = !!modalNet && headlineEv(result?.usd, modalNet.expectedValuePct) > 0;

  return (
    <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-card border border-border rounded-2xl w-full max-w-lg max-h-[80vh] overflow-y-auto"
        onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between p-5 border-b border-border">
          <div>
            <h3 className="font-bold text-gray-100 text-base">{symbol.replace('USDT', '')} 상세 백테스트</h3>
            <p className="text-xs text-gray-500 mt-0.5">{conditions.rsi.timeframe}봉 × 최근 1500 캔들</p>
          </div>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-200 text-xl w-8 h-8 flex items-center justify-center">×</button>
        </div>

        <div className="p-5">
          {loading && (
            <div className="text-center py-10">
              <div className="inline-block w-6 h-6 border-2 border-accent border-t-transparent rounded-full animate-spin mb-3" />
              <p className="text-sm text-gray-400">백테스트 실행 중...</p>
            </div>
          )}
          {error && <p className="text-down text-sm">{error}</p>}
          {result && !loading && (
            <>
              {result.totalTrades === 0 ? (
                <p className="text-gray-400 text-sm text-center py-6">
                  이 코인에서 조건 충족 신호 없음<br />
                  <span className="text-xs text-gray-500 mt-1 block">조건 범위를 넓히거나 다른 타임프레임을 시도하세요</span>
                </p>
              ) : (
                <>
                  <div className="mb-3"><MoneyEv stats={result.usd} pctEv={modalNet!.expectedValuePct} isNet={modalNet!.isNet} /></div>
                  <div className="grid grid-cols-3 gap-3 mb-4">
                    {[
                      { label: '총 신호', value: `${result.totalTrades}회` },
                      { label: '승률', value: `${(modalNet!.winRate * 100).toFixed(1)}%`, color: modalNet!.winRate >= 0.5 ? 'text-up' : 'text-down' },
                      { label: '평균 수익', value: `+${modalNet!.avgProfitPct.toFixed(1)}%`, color: 'text-up' },
                    ].map(({ label, value, color }) => (
                      <div key={label} className="bg-surface rounded-lg p-3 text-center">
                        <div className={`text-lg font-bold num ${color ?? 'text-gray-100'}`}>{value}</div>
                        <div className="text-xs text-gray-500 mt-0.5">{label}</div>
                      </div>
                    ))}
                  </div>
                  {costSummary(result) && <p className="text-xs text-gray-500 mb-1">{costSummary(result)}</p>}
                  <div className="space-y-1.5 max-h-60 overflow-y-auto">
                    <p className="text-xs text-gray-500 mb-2">개별 거래 내역</p>
                    {result.trades.map((t, i) => (
                      <div key={i} className="text-xs p-2 bg-surface rounded-lg space-y-1">
                        <div className="flex items-center justify-between">
                          <span className="text-gray-400">{fmtDate(t.entryTime)}</span>
                          <span className={`font-semibold num ${(t.netPnlPct ?? t.pnlPct) > 0 ? 'text-up' : 'text-down'}`}
                            title={t.netPnlPct !== undefined ? `가격 ${t.pnlPct.toFixed(2)}% · 수수료 $${(t.commissionUsdt ?? 0).toFixed(2)} · 체결 밀림 $${(t.slippageUsdt ?? 0).toFixed(2)} · 펀딩 ${t.fundingMissing ? '미반영' : '$' + (t.fundingUsdt ?? 0).toFixed(2)}` : undefined}>
                            {(t.netPnlPct ?? t.pnlPct) > 0 ? '+' : ''}{(t.netPnlPct ?? t.pnlPct).toFixed(2)}%
                          </span>
                          <span className={`px-1.5 py-0.5 rounded ${
                            t.exitReason === 'takeProfit' ? 'bg-up/15 text-up' :
                            t.exitReason === 'stopLoss'   ? 'bg-down/15 text-down' :
                            'bg-border text-gray-400'
                          }`}>
                            {t.exitReason === 'takeProfit' ? '익절' : t.exitReason === 'stopLoss' ? '손절' : '타임아웃'}
                          </span>
                        </div>
                        <div className="flex items-center justify-between text-gray-500">
                          <span>진입 <span className="text-gray-300 num">${t.entryPrice.toFixed(5)}</span></span>
                          <span>평균진입 <span className="text-yellow-400 num">${t.avgEntryPrice.toFixed(5)}</span></span>
                          <span>청산 <span className="text-gray-300 num">${t.exitPrice.toFixed(5)}</span></span>
                          <span>그리드 <span className="text-accent num">{t.gridsFilled}개</span></span>
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

// ── 검증 결과 패널 ────────────────────────────────────────────

const INTERVAL_MINS: Record<string, number> = {
  '1m': 1, '5m': 5, '15m': 15, '30m': 30, '1h': 60, '4h': 240, '1d': 1440
};
function intervalToPeriodLabel(interval: string): string {
  const mins = INTERVAL_MINS[interval] ?? 60;
  const days = Math.round(1500 * mins / (24 * 60));
  if (days >= 365) return `약 ${Math.round(days / 365)}년`;
  return `약 ${days}일`;
}

function ValidationPanel({ result, loading, progress, conditions, trade, side }: {
  result: ValidationResult | null;
  loading: boolean;
  progress: { done: number; total: number } | null;
  conditions: StrategyConditions;
  trade: TradeConfig;
  side: Side;
}) {
  const [showPerCoin, setShowPerCoin] = useState(false);
  const [selectedCoin, setSelectedCoin] = useState<string | null>(null);

  if (loading) {
    return (
      <div className="card text-center py-8">
        <div className="inline-block w-6 h-6 border-2 border-accent border-t-transparent rounded-full animate-spin mb-3" />
        <p className="text-sm text-gray-400">
          전체 알트코인 데이터 수집 중...
          {progress && progress.total > 0 && <span className="num text-gray-200"> {progress.done} / {progress.total}개 ({Math.floor(progress.done / progress.total * 100)}%)</span>}
        </p>
        <p className="text-xs text-gray-500 mt-1">처음 실행 시 코인 수에 따라 보통 3~10분 (바이낸스 요청 한도 내에서 천천히 받음, 다른 화면으로 가도 계속됨) · 30분 내 재실행은 빠름</p>
      </div>
    );
  }

  if (!result) return null;

  // 승률·EV·평균은 순손익(펀딩피·수수료 반영) 기준 — 옛 응답이면 가격 기준으로 폴백
  const nv  = netStatsOf(result);
  const rnv = result.recentNet ?? { winRate: result.recentWinRate, avgProfitPct: result.recentAvgProfitPct, avgLossPct: result.recentAvgLossPct, expectedValuePct: result.recentExpectedValuePct };
  // 판정은 금액 기준 EV로 — % 평균은 그리드 체결 후 손절의 무게를 과소평가해 실제로는 손실인 전략도 플러스로 나옴
  const isPositiveEV = headlineEv(result.usd, nv.expectedValuePct) > 0;
  const winPct = (nv.winRate * 100).toFixed(1);
  const netWins = Math.round(nv.winRate * result.totalSignals);

  if (result.totalSignals === 0) {
    return (
      <div className="card border-warn/30 bg-warn/5">
        <p className="text-sm text-warn font-medium">신호 없음</p>
        <p className="text-xs text-gray-400 mt-1">{result.message}</p>
        <p className="text-xs text-gray-500 mt-2">
          분석한 코인: {result.coinsAnalyzed}개 (Binance USDT 페어 중 일 거래량 $200K 이상, 메이저 코인 제외)
        </p>
      </div>
    );
  }

  return (
    <>
      {selectedCoin && (
        <CoinDetailModal symbol={selectedCoin} conditions={conditions} trade={trade} side={side} onClose={() => setSelectedCoin(null)} />
      )}
      <div className={`card border ${isPositiveEV ? 'border-up/30 bg-up/5' : 'border-down/30 bg-down/5'}`}>
        <div className="flex items-start justify-between mb-4">
          <div>
            <p className="section-title">전략 성과 검증 결과</p>
            <p className="text-xs text-gray-500 mt-0.5">
              Binance USDT 전체 페어 · {result.coinsAnalyzed}개 코인 · {result.interval}봉 {intervalToPeriodLabel(result.interval)}
            </p>
          </div>
          <span className={`text-xs font-bold px-2 py-1 rounded-full flex-shrink-0 ${isPositiveEV ? 'bg-up/20 text-up' : 'bg-down/20 text-down'}`}>
            {isPositiveEV ? '이 기간 수익' : '이 기간 손실'}
          </span>
        </div>
        {(result.coinsFailed ?? 0) > 0 && (
          <div className="text-xs mb-3 p-2 rounded-lg bg-warn/10 text-warn">
            ⚠ {result.coinsFailed}개 코인이 바이낸스 조회 실패로 빠졌습니다 — 표본이 불완전해 EV가 실제와 다를 수 있으니 잠시 후 다시 검증하세요.
          </div>
        )}
        <div className={`text-sm font-medium mb-4 p-3 rounded-lg ${isPositiveEV ? 'bg-up/10 text-up' : 'bg-down/10 text-down'}`}>
          조건이 과거에 <strong>{result.totalSignals}번</strong> 발생 →{' '}
          <strong>{netWins}번</strong> 수익 · <strong>{result.totalSignals - netWins}번</strong> 손실
          <span className="text-gray-400 font-normal"> (승률 {winPct}%)</span>
        </div>
        {/* 전체 기간 통계 */}
        <div className="mb-1">
          <div className="text-xs text-gray-500 mb-1">전체 기간 ({intervalToPeriodLabel(result.interval)} · {result.totalSignals}건)</div>
          <div className="text-xs text-gray-600 mb-2">※ 상장폐지 코인 포함 — 최근 62일에 신호 없으면 현재 비활성</div>
          <MoneyEv stats={result.usd} pctEv={nv.expectedValuePct} isNet={nv.isNet} />
          <p className="text-xs text-gray-500 mt-2 mb-3">
            이 기간의 결과일 뿐입니다. 기간이 짧으면 시장 분위기에 따라 플러스와 마이너스가 쉽게 바뀝니다.
          </p>
        </div>

        {/* 최근 62일 통계 */}
        {result.recentTotalSignals !== undefined && (() => {
          const rWinPct = (rnv.winRate * 100).toFixed(1);
          return (
            <div className="mb-4">
              <div className="text-xs text-gray-500 mb-2">
                최근 62일
                {result.recentTotalSignals > 0
                  ? ` · ${result.recentTotalSignals}건 · 약 ${(62 / result.recentTotalSignals).toFixed(1)}일당 한 번 · 승률 ${rWinPct}%`
                  : ' · 신호 없음'}
              </div>
              {result.recentTotalSignals > 0 ? (
                <MoneyEv stats={result.recentUsd} pctEv={rnv.expectedValuePct} isNet={nv.isNet} />
              ) : (
                <div className="text-xs text-gray-600 bg-surface rounded-lg p-3">최근 62일 내 신호 없음 (상장폐지 또는 조건 미충족)</div>
              )}
            </div>
          );
        })()}

        {/* 평균 수익/손실 */}
        <div className="grid grid-cols-2 gap-2 mb-4">
          <div className="bg-surface rounded-lg p-3 text-center">
            <div className="text-lg font-bold num text-up">+{nv.avgProfitPct.toFixed(1)}%</div>
            <div className="text-xs text-gray-500 mt-0.5">평균 수익 (전체)</div>
          </div>
          <div className="bg-surface rounded-lg p-3 text-center">
            <div className="text-lg font-bold num text-down">-{nv.avgLossPct.toFixed(1)}%</div>
            <div className="text-xs text-gray-500 mt-0.5">평균 손실 (전체)</div>
          </div>
        </div>
        {costSummary(result) && (
          <p className="text-xs text-gray-500 mb-4">
            승률·평균·EV는 펀딩피·수수료(시장가 0.05%)·체결 밀림(진입 0.1%, 익절·손절 0.5% — 실거래 측정값)을 뺀 순손익 기준 · {costSummary(result)}
          </p>
        )}
        <button onClick={() => setShowPerCoin(v => !v)} className="text-xs text-accent hover:underline flex items-center gap-1">
          {showPerCoin ? '▲' : '▼'} 코인별 신호 상세 ({result.coinsWithSignal}개 코인)
          <span className="text-gray-500">· 클릭하면 상세 백테스트</span>
        </button>
        {showPerCoin && (
          <div className="mt-3 space-y-1.5">
            {result.perCoin.map(coin => (
              <button key={coin.symbol} onClick={() => setSelectedCoin(coin.symbol)}
                className="w-full flex items-center gap-3 hover:bg-white/5 rounded-lg p-1.5 transition-colors text-left">
                <span className="text-xs text-accent hover:underline w-24 flex-shrink-0 font-medium">{coin.symbol.replace('USDT', '')} →</span>
                <div className="flex flex-col items-start w-32 flex-shrink-0">
                  <span className="text-xs text-gray-500 num">전체 {coin.signals}회</span>
                  <span className={`text-xs num ${coin.recentSignals > 0 ? 'text-gray-300' : 'text-gray-600'}`}>
                    최근 {coin.recentSignals}회
                    {coin.recentSignals > 0 && <span className="text-gray-500"> ({(62 / coin.recentSignals).toFixed(0)}일당 한 번)</span>}
                  </span>
                </div>
                <div className="flex-1 h-1.5 bg-border rounded-full overflow-hidden">
                  <div className={`h-full rounded-full ${coin.winRate >= 0.5 ? 'bg-up' : 'bg-down'}`} style={{ width: `${coin.winRate * 100}%` }} />
                </div>
                <span className={`text-xs font-bold num w-10 text-right flex-shrink-0 ${coin.winRate >= 0.5 ? 'text-up' : 'text-down'}`}>
                  {(coin.winRate * 100).toFixed(0)}%
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
    </>
  );
}

// ── PDF 방식 자동 손절가 계산 (프론트 미리보기용) ─────────────────

function calcPdfSlPct(leverage: number, gridLevels: number, gridSpacing: number): number {
  const step = gridSpacing / 100 / leverage;
  let sumPrices = 1.0;
  let count = 1;
  for (let i = 0; i < gridLevels; i++) {
    const avg  = sumPrices / count;
    const next = avg * (1 + step);
    sumPrices += next;
    count++;
  }
  const pdfSlPct     = (sumPrices / count) * (1 + step) * 100 - 100;
  const isolatedSlPct = 99 / leverage;
  return Math.min(pdfSlPct, isolatedSlPct);
}

// ── 메인 컴포넌트 ─────────────────────────────────────────────

let defaultApplied = false;

export default function Strategy() {
  const {
    draftConditions, draftTrade, draftSide, setDraftConditions, setDraftTrade, setDraftSide,
    strategies, setStrategies,
    validationResult, setValidationResult, validating, setValidating,
    validateProgress, setValidateProgress
  } = useStore();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const emptyFields = useRef(new Set<string>());
  const [editingId, setEditingId] = useState<string | null>(null);
  const [strategyName, setStrategyName] = useState('기본 전략');
  const [saved, setSaved] = useState(false);
  const [recommended, setRecommended] = useState<AdminPreset[]>([]);
  const [showPresets, setShowPresets] = useState(false);
  const [applyMsg, setApplyMsg] = useState('');

  useEffect(() => {
    getStrategies().then(strats => {
      setStrategies(strats);
      // ?edit=id 파라미터로 편집 모드 진입
      const editId = searchParams.get('edit');
      if (editId) {
        const target = strats.find(s => s.id === editId);
        if (target) {
          setEditingId(editId);
          setStrategyName(target.name);
          // 저장된 전략에 필드가 없으면(기존 전략) 현재 draft의 기본값이 새어 들어오지 않도록 100으로 고정
          setDraftConditions({ ...OPTIONAL_CONDITIONS_OFF, candidateTopPct: FULL_CANDIDATE_TOP_PCT, ...target.conditions });
          setDraftTrade({ ...OPTIONAL_TRADE_OFF, ...target.trade });
          setDraftSide(target.side ?? 'SHORT');
          defaultApplied = true; // 기본값 덮어쓰기 방지
        }
      }
    }).catch(() => {});

    getPresets().then(({ default: def, recommended: rec }) => {
      setRecommended(rec);
      if (!defaultApplied && def) {
        defaultApplied = true;
        setDraftConditions({ ...OPTIONAL_CONDITIONS_OFF, candidateTopPct: DEFAULT_CANDIDATE_TOP_PCT, ...(def.conditions as StrategyConditions) });
        setDraftTrade({ ...OPTIONAL_TRADE_OFF, ...(def.trade as TradeConfig) });
        setDraftSide(def.side ?? 'SHORT');
        setStrategyName(def.name);
      }
    }).catch(() => {});
  }, []);

  function applyPreset(p: AdminPreset) {
    setDraftConditions({ ...OPTIONAL_CONDITIONS_OFF, candidateTopPct: DEFAULT_CANDIDATE_TOP_PCT, ...(p.conditions as StrategyConditions) });
    setDraftTrade({ ...OPTIONAL_TRADE_OFF, ...(p.trade as TradeConfig) });
    setDraftSide(p.side ?? 'SHORT');
    setStrategyName(p.name);
    setApplyMsg(`"${p.name}" 적용됨`);
    setShowPresets(false);
    setTimeout(() => setApplyMsg(''), 2000);
  }

  const setChange = (key: 'min' | 'max', v: number) =>
    setDraftConditions({ priceChange24h: { ...draftConditions.priceChange24h, [key]: v } });

  const checkEmpty = () => {
    if (emptyFields.current.size > 0) {
      alert('입력값이 비어있는 항목이 있습니다. 모든 값을 입력해주세요.');
      return true;
    }
    return false;
  };

  const handleValidate = async () => {
    if (checkEmpty()) return;
    setValidating(true);
    setValidationResult(null);
    setValidateProgress(null);
    try {
      const result: ValidationResult = await validateStrategy(
        { conditions: draftConditions, trade: draftTrade, side: draftSide },
        (done, total) => setValidateProgress({ done, total }),
      );
      setValidationResult(result);
    } catch (e: any) {
      alert(`검증 오류: ${e.response?.data?.error ?? e.message}`);
    } finally {
      setValidating(false);
    }
  };

  const handleSave = async () => {
    if (checkEmpty()) return;
    try {
      if (editingId) {
        await updateStrategy(editingId, { name: strategyName, conditions: draftConditions, trade: draftTrade, side: draftSide });
      } else {
        await createStrategy({ name: strategyName, enabled: false, side: draftSide, coins: [], conditions: draftConditions, trade: draftTrade });
      }
      setStrategies(await getStrategies());
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch (e: any) {
      alert(`저장 오류: ${e.response?.data?.error ?? e.message}`);
    }
  };

  const handleCancelEdit = () => {
    setEditingId(null);
    setSearchParams({});
    defaultApplied = false;
    // 기본 프리셋으로 복원
    getPresets().then(({ default: def }) => {
      if (def) {
        setDraftConditions({ ...OPTIONAL_CONDITIONS_OFF, candidateTopPct: DEFAULT_CANDIDATE_TOP_PCT, ...(def.conditions as StrategyConditions) });
        setDraftTrade({ ...OPTIONAL_TRADE_OFF, ...(def.trade as TradeConfig) });
        setDraftSide(def.side ?? 'SHORT');
        setStrategyName(def.name);
        defaultApplied = true;
      }
    }).catch(() => {});
  };

  const handleStartEdit = (s: (typeof strategies)[0]) => {
    setEditingId(s.id);
    setStrategyName(s.name);
    setDraftConditions({ ...OPTIONAL_CONDITIONS_OFF, candidateTopPct: FULL_CANDIDATE_TOP_PCT, ...s.conditions });
    setDraftTrade({ ...OPTIONAL_TRADE_OFF, ...s.trade });
    setDraftSide(s.side ?? 'SHORT');
    setSearchParams({ edit: s.id });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleDelete = async (id: string) => {
    if (!confirm('전략을 삭제하시겠습니까?')) return;
    await deleteStrategy(id);
    setStrategies(strategies.filter(s => s.id !== id));
  };

  const handleToggle = async (id: string) => {
    const updated = await toggleStrategy(id);
    setStrategies(strategies.map(s => s.id === id ? updated : s));
  };

  const TF_LABEL: Record<string, string> = { '1h': '1시간봉', '4h': '4시간봉', '1d': '일봉' };
  const CHANGE_TF_LABEL: Record<string, string> = { '1h': '1시간', '4h': '4시간', '24h': '24시간' };

  return (
    <div className="space-y-6 max-w-3xl">
      <div>
        <h1 className="page-title">전략 설정</h1>
        <p className="page-sub">{draftSide === 'LONG' ? '롱' : '숏'} 진입 조건과 그리드 파라미터를 설정하고 과거 성과를 검증합니다</p>
      </div>

      {/* 추천 전략 패널 */}
      {recommended.length > 0 && (
        <div className="card">
          <button onClick={() => setShowPresets(v => !v)} className="flex items-center justify-between w-full text-left">
            <div>
              <h2 className="section-title">추천 전략</h2>
              <p className="text-xs text-gray-500 mt-0.5">클릭하면 해당 전략으로 설정이 바뀝니다</p>
            </div>
            <span className="text-gray-500 text-sm">{showPresets ? '▲' : '▼'}</span>
          </button>
          {showPresets && (
            <div className="mt-3 grid grid-cols-1 md:grid-cols-2 gap-2">
              {recommended.map(p => (
                <button key={p.id} onClick={() => applyPreset(p)}
                  className="text-left p-3 bg-surface rounded-lg border border-border hover:border-accent/50 hover:bg-accent/5 transition-colors">
                  <div className="text-sm font-medium text-gray-200 flex items-center gap-1.5">
                    {p.name}
                    <span className={`text-[10px] px-1.5 py-0.5 rounded-full ${(p.side ?? 'SHORT') === 'LONG' ? 'bg-up/15 text-up' : 'bg-down/15 text-down'}`}>
                      {(p.side ?? 'SHORT') === 'LONG' ? '롱' : '숏'}
                    </span>
                  </div>
                  <div className="text-xs text-gray-500 mt-0.5">
                    RSI ≥ {p.conditions.rsi.min} · {CHANGE_TF_LABEL[p.conditions.priceChangeTimeframe ?? '24h']} +{p.conditions.priceChange24h.min}% · {p.trade.leverage}x
                  </div>
                </button>
              ))}
            </div>
          )}
          {applyMsg && (
            <div className="mt-2 text-xs text-green-400 bg-green-400/10 border border-green-400/20 rounded-lg px-3 py-1.5">{applyMsg}</div>
          )}
        </div>
      )}

      {/* 진입 조건 */}
      <div className="card space-y-5">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="section-title">진입 조건</h2>
            <p className="text-xs text-gray-500 mt-1">아래 조건이 동시에 충족될 때 {draftSide === 'LONG' ? '롱' : '숏'} 진입 신호가 발생합니다 (AND 조건)</p>
          </div>
          <div className="flex gap-1 flex-shrink-0">
            {(['SHORT', 'LONG'] as const).map(sd => (
              <button key={sd} type="button"
                onClick={() => {
                  if (sd === draftSide) return;
                  setDraftConditions(mirrorConditionsForSide(draftConditions, draftSide, sd));
                  setDraftTrade(mirrorTradeForSide(draftTrade, draftSide, sd));
                  setDraftSide(sd);
                }}
                className={`px-3 py-1.5 text-xs font-semibold rounded-lg border transition-colors ${
                  draftSide === sd
                    ? (sd === 'SHORT' ? 'border-down bg-down/10 text-down' : 'border-up bg-up/10 text-up')
                    : 'border-border text-gray-400 hover:border-gray-500'
                }`}>
                {sd === 'SHORT' ? '숏' : '롱'}
              </button>
            ))}
          </div>
        </div>

        {/* RSI + 봉 설정 */}
        <div className="flex flex-wrap gap-4 items-end">
          <div>
            {draftSide === 'SHORT' ? (
              <NumberInput
                label={`RSI (${draftConditions.rsi.period}일) 최솟값`}
                value={draftConditions.rsi.min}
                onChange={v => setDraftConditions({ rsi: { ...draftConditions.rsi, min: v } })}
                min={0} max={100} unit="이상"
                fieldId="rsi-min" emptyTracker={emptyFields}
              />
            ) : (
              <NumberInput
                label={`RSI (${draftConditions.rsi.period}일) 최댓값`}
                value={draftConditions.rsi.max}
                onChange={v => setDraftConditions({ rsi: { ...draftConditions.rsi, max: v } })}
                min={0} max={100} unit="이하"
                fieldId="rsi-max" emptyTracker={emptyFields}
              />
            )}
          </div>
          <div>
            <label className="label">RSI 기간</label>
            <select className="input w-24"
              value={draftConditions.rsi.period}
              onChange={e => setDraftConditions({ rsi: { ...draftConditions.rsi, period: +e.target.value } })}>
              {[5, 7, 14].map(p => <option key={p} value={p}>{p}일</option>)}
            </select>
          </div>
          <div>
            <label className="label">RSI 기준 봉</label>
            <select className="input w-28"
              value={draftConditions.rsi.timeframe}
              onChange={e => setDraftConditions({ rsi: { ...draftConditions.rsi, timeframe: e.target.value } })}>
              {['1h', '4h', '1d'].map(tf => <option key={tf} value={tf}>{TF_LABEL[tf]}</option>)}
            </select>
          </div>
        </div>

        {/* 가격 변화 */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-5 items-end">
          <RangeInput label={draftSide === 'SHORT' ? '가격 상승률' : '가격 변화율 (하락은 음수로 입력)'} unit="%"
            minVal={draftConditions.priceChange24h.min} maxVal={draftConditions.priceChange24h.max}
            onMinChange={v => setChange('min', v)} onMaxChange={v => setChange('max', v)}
            fieldIdMin="change-min" fieldIdMax="change-max" emptyTracker={emptyFields} />
          <div>
            <label className="label">기준 시간</label>
            <div className="flex gap-1">
              {(['1h', '4h', '24h'] as const).map(tf => (
                <button key={tf}
                  onClick={() => setDraftConditions({ priceChangeTimeframe: tf })}
                  className={`flex-1 py-1.5 text-xs rounded-lg border transition-colors ${
                    (draftConditions.priceChangeTimeframe ?? '24h') === tf
                      ? 'border-accent bg-accent/10 text-accent'
                      : 'border-border text-gray-400 hover:border-gray-500'
                  }`}>
                  {CHANGE_TF_LABEL[tf]}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* 체크박스 조건들 */}
        <div className="space-y-3">
          <div className="space-y-2">
            <NumberInput label="후보 코인 범위" value={draftConditions.candidateTopPct ?? FULL_CANDIDATE_TOP_PCT}
              onChange={v => setDraftConditions({ candidateTopPct: v })} min={10} max={100}
              unit="% (거래량 상위 코인만 스캔 · 100 = 전체)" fieldId="candidate-top-pct" emptyTracker={emptyFields} />
            <p className="text-xs text-gray-600">
              거래량이 적은 코인을 빼 호가가 얕아 생기는 슬리피지 손실을 줄이고 캔들 조회량을 낮춥니다. 승률 검증·비교에도 같은 범위가 적용됩니다.
            </p>
          </div>
          <div className="space-y-2">
            <div className="flex items-center gap-3">
              <input type="checkbox" id="minListingDays" className="w-4 h-4 accent-accent"
                checked={draftConditions.minListingDays != null}
                onChange={e => setDraftConditions({ minListingDays: e.target.checked ? 30 : null })} />
              <label htmlFor="minListingDays" className="text-sm text-gray-300 cursor-pointer">
                상장 초기 코인 제외 <span className="text-gray-500 text-xs">(상장 빔 변동성 회피 — 선물 상장일 기준)</span>
              </label>
            </div>
            {draftConditions.minListingDays != null && (
              <div className="ml-7">
                <NumberInput label="" value={draftConditions.minListingDays}
                  onChange={v => setDraftConditions({ minListingDays: v })} min={1} max={365} unit="일 미만 상장 코인 제외"
                  fieldId="min-listing-days" emptyTracker={emptyFields} />
              </div>
            )}
          </div>
          <div className="space-y-2">
            <div className="flex items-center gap-3">
              <input type="checkbox" id="minPullback" className="w-4 h-4 accent-accent"
                checked={draftConditions.minPullback24hPct != null}
                onChange={e => setDraftConditions({ minPullback24hPct: e.target.checked ? 10 : undefined })} />
              <label htmlFor="minPullback" className="text-sm text-gray-300 cursor-pointer">
                {draftSide === 'SHORT'
                  ? <>24시간 고점 대비 하락률 <span className="text-gray-500 text-xs">(급등이 꺾이기 시작한 코인만 진입)</span></>
                  : <>24시간 저점 대비 반등률 <span className="text-gray-500 text-xs">(급락이 멈추고 반등한 코인만 진입)</span></>}
              </label>
            </div>
            {draftConditions.minPullback24hPct != null && (
              <div className="ml-7 space-y-2">
                <NumberInput label="" value={draftConditions.minPullback24hPct}
                  onChange={v => setDraftConditions({ minPullback24hPct: v })} min={0} max={90}
                  unit={draftSide === 'SHORT' ? '% 이상 내려왔을 때만 진입' : '% 이상 올라왔을 때만 진입'} fieldId="min-pullback" emptyTracker={emptyFields} />
                <p className="text-xs text-gray-600">
                  {draftSide === 'SHORT'
                    ? `예: 24시간 최고가가 100이면 ${+(100 - draftConditions.minPullback24hPct).toFixed(2)} 이하로 내려왔을 때만 숏. `
                    : `예: 24시간 최저가가 100이면 ${+(100 + draftConditions.minPullback24hPct).toFixed(2)} 이상으로 올라왔을 때만 롱. `}
                  가격 변화율 조건도 그대로 함께 만족해야 합니다. 백테스트·전략 검증·가상·실거래에 똑같이 적용됩니다.
                </p>
              </div>
            )}
          </div>
          <div className="space-y-2">
            <div className="flex items-center gap-3">
              <input type="checkbox" id="maxFundingCost" className="w-4 h-4 accent-accent"
                checked={draftConditions.maxFundingCostPerDay != null}
                onChange={e => setDraftConditions({ maxFundingCostPerDay: e.target.checked ? 1 : null })} />
              <label htmlFor="maxFundingCost" className="text-sm text-gray-300 cursor-pointer">
                펀딩 비용 필터 <span className="text-gray-500 text-xs">(보유 중 펀딩비를 많이 내야 하는 코인 진입 안 함)</span>
              </label>
            </div>
            {draftConditions.maxFundingCostPerDay != null && (
              <div className="ml-7 space-y-2">
                <NumberInput label="" value={draftConditions.maxFundingCostPerDay}
                  onChange={v => setDraftConditions({ maxFundingCostPerDay: v })} min={0} max={100}
                  unit="% 넘으면 진입 안 함 (하루 펀딩 비용, 포지션 명목가치 대비)" fieldId="max-funding-cost" emptyTracker={emptyFields} />
                <p className="text-xs text-gray-600">
                  하루 비용 = 직전 정산 펀딩비 × 하루 정산 횟수. {draftSide === 'SHORT' ? '숏은 펀딩비가 마이너스일 때 비용' : '롱은 펀딩비가 플러스일 때 비용'}입니다.
                  예: 1시간 정산 −0.4% → 하루 9.6% / 8시간 정산 −0.01% → 하루 0.03%. 레버리지 2배면 증거금 대비로는 그 2배입니다.
                  백테스트·전략 검증에도 같은 규칙이 적용됩니다.
                </p>
                {editingId
                  ? <FundingWhatIf strategyId={editingId} limit={draftConditions.maxFundingCostPerDay} />
                  : <p className="text-xs text-gray-600">저장된 전략을 '수정'으로 열면 과거 거래로 효과를 확인할 수 있습니다.</p>}
              </div>
            )}
          </div>
          <div className="space-y-2">
            <div className="flex items-center gap-3">
              <input type="checkbox" id="noRecentCrash" className="w-4 h-4 accent-accent"
                checked={draftConditions.noRecentCrash != null}
                onChange={e => setDraftConditions({ noRecentCrash: e.target.checked ? { days: 7, dropPct: 50 } : null })} />
              <label htmlFor="noRecentCrash" className="text-sm text-gray-300 cursor-pointer">
                {draftSide === 'SHORT'
                  ? <>최근 급락 이력 있으면 제외 <span className="text-gray-500 text-xs">(이미 크게 떨어진 코인의 반등을 급등으로 오인 방지)</span></>
                  : <>최근 급등 이력 있으면 제외 <span className="text-gray-500 text-xs">(이미 크게 오른 코인의 눌림목을 저점으로 오인 방지)</span></>}
              </label>
            </div>
            {draftConditions.noRecentCrash != null && (
              <div className="ml-7 flex items-center gap-2">
                <NumberInput label="" value={draftConditions.noRecentCrash.days}
                  onChange={v => setDraftConditions({ noRecentCrash: { ...draftConditions.noRecentCrash!, days: v } })}
                  min={1} max={30} unit="일 이내" fieldId="crash-days" emptyTracker={emptyFields} />
                <NumberInput label="" value={draftConditions.noRecentCrash.dropPct}
                  onChange={v => setDraftConditions({ noRecentCrash: { ...draftConditions.noRecentCrash!, dropPct: v } })}
                  min={10} max={90} unit={draftSide === 'SHORT' ? '% 이상 급락 시 제외' : '% 이상 급등 시 제외'} fieldId="crash-pct" emptyTracker={emptyFields} />
              </div>
            )}
          </div>
          <div className="space-y-2">
            <div className="flex items-center gap-3">
              <input type="checkbox" id="btcChangeFilter" className="w-4 h-4 accent-accent"
                checked={draftConditions.btcChangeFilter != null}
                onChange={e => setDraftConditions({
                  btcChangeFilter: e.target.checked
                    ? { timeframe: '24h', min: -100, max: draftSide === 'SHORT' ? 5 : 100 }
                    : null
                })} />
              <label htmlFor="btcChangeFilter" className="text-sm text-gray-300 cursor-pointer">
                BTC 변동률 필터 <span className="text-gray-500 text-xs">(시장 전체가 트렌드로 움직이는 구간엔 신규 진입 보류)</span>
              </label>
            </div>
            {draftConditions.btcChangeFilter != null && (
              <div className="ml-7 space-y-2">
                <RangeInput label="BTC 변동률 이 범위 안일 때만 진입" unit="%"
                  minVal={draftConditions.btcChangeFilter!.min} maxVal={draftConditions.btcChangeFilter!.max}
                  onMinChange={v => setDraftConditions({ btcChangeFilter: { ...draftConditions.btcChangeFilter!, min: v } })}
                  onMaxChange={v => setDraftConditions({ btcChangeFilter: { ...draftConditions.btcChangeFilter!, max: v } })}
                  fieldIdMin="btc-change-min" fieldIdMax="btc-change-max" emptyTracker={emptyFields} />
                <div className="flex items-center gap-2">
                  <span className="text-xs text-gray-500">기준 시간</span>
                  <div className="flex gap-1">
                    {(['1h', '4h', '24h'] as const).map(tf => (
                      <button key={tf} type="button"
                        onClick={() => setDraftConditions({ btcChangeFilter: { ...draftConditions.btcChangeFilter!, timeframe: tf } })}
                        className={`px-3 py-1 text-xs rounded-lg border transition-colors ${
                          draftConditions.btcChangeFilter!.timeframe === tf
                            ? 'border-accent bg-accent/10 text-accent'
                            : 'border-border text-gray-400 hover:border-gray-500'
                        }`}>
                        {CHANGE_TF_LABEL[tf]}
                      </button>
                    ))}
                  </div>
                </div>
                <p className="text-xs text-gray-600">
                  {draftSide === 'SHORT'
                    ? '예: 최소 -100, 최대 +5 → BTC가 5% 넘게 오른 상태면(트렌드 상승장) 숏 신규 진입 보류'
                    : '예: 최소 -5, 최대 +100 → BTC가 5% 넘게 빠진 상태면(트렌드 하락장) 롱 신규 진입 보류'}
                </p>
              </div>
            )}
          </div>
          {/* BTC 도미넌스 조건 — 비활성 (나중에 추가 예정)
          <div className="flex items-center gap-3 opacity-40 pointer-events-none">
            <input type="checkbox" className="w-4 h-4" disabled />
            <label className="text-sm text-gray-500">
              BTC 도미넌스 ≤ {draftConditions.btcDominanceMax}% (비활성)
            </label>
          </div>
          */}
        </div>

        {/* 스코어 안내 */}
        <div className="text-xs text-gray-500 bg-surface rounded-lg p-3">
          스코어 배점: RSI 50 · 가격변화 50 = 100점 → 100점 충족 시 신호
        </div>
      </div>

      {/* 그리드 거래 설정 */}
      <div className="card space-y-5">
        <div className="flex items-center justify-between">
          <h2 className="section-title">거래 설정</h2>
          <label className="flex items-center gap-2 cursor-pointer select-none">
            <input type="checkbox" className="w-4 h-4 accent-accent"
              checked={draftTrade.gridEnabled !== false}
              onChange={e => setDraftTrade({ gridEnabled: e.target.checked })} />
            <span className="text-sm text-gray-300">그리드 DCA 사용</span>
          </label>
        </div>
        <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
          <NumberInput label="레버리지"          value={draftTrade.leverage}        onChange={v => setDraftTrade({ leverage: v })}        min={1} max={10}  unit="x"       fieldId="leverage"     emptyTracker={emptyFields} />
          <NumberInput label="초기 진입 금액"    value={draftTrade.entryAmountUsdt} onChange={v => setDraftTrade({ entryAmountUsdt: v })} min={10}          unit="USDT"    fieldId="entry-amt"    emptyTracker={emptyFields} />
          {draftTrade.gridEnabled !== false && (
            <>
              <NumberInput label="그리드 레벨 수"    value={draftTrade.gridLevels}  onChange={v => setDraftTrade({ gridLevels: v })}  min={1} max={20}               fieldId="grid-levels"  emptyTracker={emptyFields} />
              <NumberInput label="물타기 간격 (PDF)" value={draftTrade.gridSpacing} onChange={v => setDraftTrade({ gridSpacing: v })} min={1} max={200}              fieldId="grid-spacing" emptyTracker={emptyFields} />
              <NumberInput label="청산가 안전마진"   value={draftTrade.liquidationSafetyPct ?? 99} onChange={v => setDraftTrade({ liquidationSafetyPct: v })} min={50} max={99} unit="%" fieldId="liq-safety" emptyTracker={emptyFields} />
            </>
          )}
          {draftTrade.gridEnabled === false && (
            <NumberInput label="손절 %" value={draftTrade.stopLossPct} onChange={v => setDraftTrade({ stopLossPct: v })} min={1} max={200} unit={draftSide === 'SHORT' ? '% 상승시' : '% 하락시'} fieldId="stop-loss" emptyTracker={emptyFields} />
          )}
          <NumberInput label="익절 목표"         value={draftTrade.takeProfitPct}   onChange={v => setDraftTrade({ takeProfitPct: v })}  min={1} max={100} unit={draftSide === 'SHORT' ? '% 하락시' : '% 상승시'} fieldId="take-profit"  emptyTracker={emptyFields} />
        </div>

        {/* 최대 보유 시간 (선택) */}
        <div className="space-y-2">
          <div className="flex items-center gap-3">
            <input type="checkbox" id="useTimeout" className="w-4 h-4 accent-accent"
              checked={draftTrade.maxDurationHours !== null}
              onChange={e => setDraftTrade({ maxDurationHours: e.target.checked ? 72 : null })} />
            <label htmlFor="useTimeout" className="text-sm text-gray-300 cursor-pointer">
              최대 보유 시간 설정 <span className="text-gray-500 text-xs">(체크 해제 시 타임아웃 없음)</span>
            </label>
          </div>
          {draftTrade.maxDurationHours !== null && (
            <div className="ml-7">
              <NumberInput label="" value={draftTrade.maxDurationHours}
                onChange={v => setDraftTrade({ maxDurationHours: v })} min={1} max={720} unit="시간"
                fieldId="max-duration" emptyTracker={emptyFields} />
            </div>
          )}
        </div>

        {/* RSI 반전 청산 (선택) */}
        <div className="space-y-2">
          <div className="flex items-center gap-3">
            <input type="checkbox" id="useRsiExit" className="w-4 h-4 accent-accent"
              checked={draftTrade.rsiExitThreshold !== null}
              onChange={e => setDraftTrade({ rsiExitThreshold: e.target.checked ? (draftSide === 'SHORT' ? 40 : 60) : null })} />
            <label htmlFor="useRsiExit" className="text-sm text-gray-300 cursor-pointer">
              RSI 반전 시 조기 청산 <span className="text-gray-500 text-xs">
                {draftSide === 'SHORT' ? '(적당선 익절 — 과매수 → 정상화 감지 시 확정)' : '(적당선 익절 — 과매도 → 정상화 감지 시 확정)'}
              </span>
            </label>
          </div>
          {draftTrade.rsiExitThreshold !== null && (
            <div className="ml-7">
              <NumberInput label="" value={draftTrade.rsiExitThreshold}
                onChange={v => setDraftTrade({ rsiExitThreshold: v })} min={10} max={90}
                unit={draftSide === 'SHORT' ? 'RSI 미만 시 청산' : 'RSI 초과 시 청산'}
                fieldId="rsi-exit" emptyTracker={emptyFields} />
            </div>
          )}
        </div>

        {/* 재진입 쿨다운 (선택) */}
        <div className="space-y-2">
          <div className="flex items-center gap-3">
            <input type="checkbox" id="useReEntryCooldown" className="w-4 h-4 accent-accent"
              checked={draftTrade.reEntryCooldownHours != null}
              onChange={e => setDraftTrade({ reEntryCooldownHours: e.target.checked ? 24 : null })} />
            <label htmlFor="useReEntryCooldown" className="text-sm text-gray-300 cursor-pointer">
              청산 후 재진입 쿨다운 <span className="text-gray-500 text-xs">(급등 지속 시 동일 코인 반복 진입 방지)</span>
            </label>
          </div>
          {draftTrade.reEntryCooldownHours != null && (
            <div className="ml-7 space-y-2">
              <NumberInput label="" value={draftTrade.reEntryCooldownHours}
                onChange={v => setDraftTrade({ reEntryCooldownHours: v })} min={1} max={168} unit="시간 동안 재진입 금지 (기본값)"
                fieldId="reentry-cooldown" emptyTracker={emptyFields} />

              <div className="flex items-center gap-3">
                <input type="checkbox" id="useSplitCooldown" className="w-4 h-4 accent-accent"
                  checked={draftTrade.reEntryCooldownWinHours != null || draftTrade.reEntryCooldownLossHours != null}
                  onChange={e => setDraftTrade(e.target.checked
                    ? { reEntryCooldownWinHours: draftTrade.reEntryCooldownHours, reEntryCooldownLossHours: draftTrade.reEntryCooldownHours }
                    : { reEntryCooldownWinHours: null, reEntryCooldownLossHours: null })} />
                <label htmlFor="useSplitCooldown" className="text-sm text-gray-300 cursor-pointer">
                  익절/손절 재진입 시간 별도 설정
                </label>
              </div>
              {(draftTrade.reEntryCooldownWinHours != null || draftTrade.reEntryCooldownLossHours != null) && (
                <div className="grid grid-cols-2 gap-3">
                  <NumberInput label="익절 후" value={draftTrade.reEntryCooldownWinHours ?? draftTrade.reEntryCooldownHours}
                    onChange={v => setDraftTrade({ reEntryCooldownWinHours: v })} min={1} max={168} unit="시간"
                    fieldId="reentry-cooldown-win" emptyTracker={emptyFields} />
                  <NumberInput label="손절 후" value={draftTrade.reEntryCooldownLossHours ?? draftTrade.reEntryCooldownHours}
                    onChange={v => setDraftTrade({ reEntryCooldownLossHours: v })} min={1} max={168} unit="시간"
                    fieldId="reentry-cooldown-loss" emptyTracker={emptyFields} />
                </div>
              )}
            </div>
          )}
          <div className="space-y-2">
            <div className="flex items-center gap-3">
              <input type="checkbox" id="maxOpenPositions" className="w-4 h-4 accent-accent"
                checked={draftTrade.maxOpenPositions != null}
                onChange={e => setDraftTrade({ maxOpenPositions: e.target.checked ? 10 : undefined })} />
              <label htmlFor="maxOpenPositions" className="text-sm text-gray-300 cursor-pointer">
                동시 보유 최대 개수 <span className="text-gray-500 text-xs">(신호가 한꺼번에 몰리는 날 진입 제한)</span>
              </label>
            </div>
            {draftTrade.maxOpenPositions != null && (
              <div className="ml-7 space-y-2">
                <NumberInput label="" value={draftTrade.maxOpenPositions}
                  onChange={v => setDraftTrade({ maxOpenPositions: Math.max(1, Math.round(v)) })} min={1} max={200} unit="개까지 (이 전략이 보유한 포지션 수)"
                  fieldId="max-open-positions" emptyTracker={emptyFields} />
                <p className="text-xs text-gray-600">
                  꽉 차면 하나가 청산될 때까지 새로 진입하지 않습니다. 이미 보유한 포지션은 건드리지 않습니다. 그리드 추가 매수는 개수에 넣지 않습니다.
                  실거래·가상거래에만 적용되고, 백테스트·전략 검증은 코인별로 따로 계산하므로 반영되지 않습니다.
                </p>
              </div>
            )}
          </div>
          <div className="flex items-center gap-3">
            <input type="checkbox" id="blockLossSymbols" className="w-4 h-4 accent-accent"
              checked={draftTrade.blockLossSymbols ?? false}
              onChange={e => setDraftTrade({ blockLossSymbols: e.target.checked })} />
            <label htmlFor="blockLossSymbols" className="text-sm text-gray-300 cursor-pointer">
              손실 발생 코인은 이후 영구 재진입 금지 <span className="text-gray-500 text-xs">(체크 시 위 손절 재진입 시간 설정 대신 항상 우선 적용)</span>
            </label>
          </div>
        </div>

        {/* 그리드 RSI 과열 포기 (선택) */}
        <div className="space-y-2">
          <div className="flex items-center gap-3">
            <input type="checkbox" id="useGridRsiSkip" className="w-4 h-4 accent-accent"
              checked={draftTrade.gridRsiSkipThreshold != null}
              onChange={e => setDraftTrade({ gridRsiSkipThreshold: e.target.checked ? (draftSide === 'SHORT' ? 90 : 10) : null })} />
            <label htmlFor="useGridRsiSkip" className="text-sm text-gray-300 cursor-pointer">
              {draftSide === 'SHORT'
                ? <>그리드 체결 시 RSI 과열이면 포기 <span className="text-gray-500 text-xs">(큰 손실 방지 — 30분봉 RSI 기준, 과열 지속 시 물타기 대신 즉시 전체청산)</span></>
                : <>그리드 체결 시 RSI 과매도(패닉)면 포기 <span className="text-gray-500 text-xs">(큰 손실 방지 — 30분봉 RSI 기준, 패닉 지속 시 물타기 대신 즉시 전체청산)</span></>}
            </label>
          </div>
          {draftTrade.gridRsiSkipThreshold != null && (
            <div className="ml-7">
              <NumberInput label="" value={draftTrade.gridRsiSkipThreshold}
                onChange={v => setDraftTrade({ gridRsiSkipThreshold: v })}
                min={draftSide === 'SHORT' ? 50 : 1} max={draftSide === 'SHORT' ? 99 : 50}
                unit={draftSide === 'SHORT' ? 'RSI 이상이면 포기' : 'RSI 이하면 포기'}
                fieldId="grid-rsi-skip" emptyTracker={emptyFields} />
            </div>
          )}
        </div>

        <div className="p-3 bg-surface rounded-lg text-xs text-gray-400 space-y-1">
          {draftTrade.gridEnabled !== false ? (
            <>
              <p>PDF 방식: 평균 진입가 기준 <span className="text-gray-300 font-semibold">{(draftTrade.gridSpacing / draftTrade.leverage).toFixed(1)}%</span> 간격으로 {draftSide === 'SHORT' ? '숏' : '롱'} {draftTrade.gridLevels}개 추가 (레버리지 분할)</p>
              <p>이론상 자동 손절: 진입가 대비 약 <span className="text-down font-semibold">{draftSide === 'SHORT' ? '+' : '-'}{calcPdfSlPct(draftTrade.leverage, draftTrade.gridLevels, draftTrade.gridSpacing).toFixed(1)}%</span> {draftSide === 'SHORT' ? '상승' : '하락'}시 청산 (레버리지 기준 추정치)</p>
              <p className="text-gray-500">※ 실제 손절가는 위 이론치와, 코인별 실제(또는 추정) 청산가까지 거리의 <span className="text-gray-300 font-semibold">{draftTrade.liquidationSafetyPct ?? 99}%</span> 지점 중 <span className="text-gray-300 font-semibold">더 가까운(안전한) 쪽</span>으로 설정됩니다 — 청산가가 이론치보다 훨씬 가까운 코인(유지증거금률이 높은 저유동성 코인 등)에서만 안전마진이 대신 적용되고, 청산가가 충분히 먼 경우(대부분)엔 위 이론치가 그대로 손절가가 됩니다. 안전마진 밖에 있는 그리드 레벨은 채워질 기회가 없어 자동으로 등록에서 제외됩니다.</p>
              <p>총 최대 노출: <span className="text-gray-300 num">${draftTrade.entryAmountUsdt * (draftTrade.gridLevels + 1)}</span> USDT × {draftTrade.leverage}x</p>
            </>
          ) : (
            <>
              <p>단순 {draftSide === 'SHORT' ? '숏' : '롱'} 포지션 — 그리드 추가 진입 없음</p>
              <p>손절: 진입가 대비 <span className="text-down font-semibold">{draftSide === 'SHORT' ? '+' : '-'}{draftTrade.stopLossPct.toFixed(1)}%</span> {draftSide === 'SHORT' ? '상승' : '하락'}시 청산 (ISOLATED)</p>
              <p>총 노출: <span className="text-gray-300 num">${draftTrade.entryAmountUsdt}</span> USDT × {draftTrade.leverage}x</p>
            </>
          )}
        </div>
      </div>

      {/* 전략 성과 검증 */}
      <div className="card space-y-4">
        <div className="flex items-start justify-between">
          <div>
            <h2 className="section-title">전략 성과 검증</h2>
            <p className="text-xs text-gray-500 mt-1">
              Binance 전체 알트코인 (일 거래량 $200K 이상) · {draftConditions.rsi.timeframe}봉 {intervalToPeriodLabel(draftConditions.rsi.timeframe)} 데이터로 승률 계산
            </p>
            <p className="text-xs text-gray-600 mt-0.5">
              ※ 분석 기간 내 상장폐지된 코인도 포함 — 코인별 상세에서 최근 62일 신호 수로 현재 활성 여부 확인 가능
            </p>
            <Link to="/comparison" className="text-xs text-accent hover:underline mt-1 inline-block">
              저장된 전략의 백테스트 vs 실제 거래 비교 →
            </Link>
            <Link to="/ai-filter" className="text-xs text-accent hover:underline mt-1 ml-3 inline-block">
              AI 진입 필터 →
            </Link>
          </div>
          <button onClick={handleValidate} disabled={validating} className="btn-outline flex-shrink-0 disabled:opacity-50">
            {validating ? '분석 중...' : '승률 검증'}
          </button>
        </div>
        <ValidationPanel result={validationResult} loading={validating} progress={validateProgress} conditions={draftConditions} trade={draftTrade} side={draftSide} />
      </div>

      {/* 저장 */}
      <div className={`card space-y-4 ${editingId ? 'border-accent/30 bg-accent/3' : ''}`}>
        <div className="flex items-center gap-2">
          <h2 className="section-title">{editingId ? '전략 수정' : '전략 저장'}</h2>
          {editingId && (
            <span className="text-xs bg-accent/15 text-accent border border-accent/25 px-2 py-0.5 rounded-full">편집 중</span>
          )}
        </div>
        <div className="flex items-center gap-3 flex-wrap">
          <input type="text" className="input w-64" placeholder="전략 이름"
            value={strategyName} onChange={e => setStrategyName(e.target.value)} />
          <button onClick={handleSave} className="btn-primary">
            {saved ? '✓ 완료' : editingId ? '수정 저장' : '저장'}
          </button>
          {editingId && (
            <button onClick={handleCancelEdit} className="btn-ghost text-xs">
              취소 (새 전략 모드로)
            </button>
          )}
        </div>
        {strategies.length > 0 && (
          <div className="space-y-2 pt-2 border-t border-border">
            {strategies.map(s => (
              <div key={s.id} className={`flex items-center justify-between p-3 rounded-lg transition-colors ${
                editingId === s.id ? 'bg-accent/8 border border-accent/25' : 'bg-surface'
              }`}>
                <div>
                  <span className={`text-[10px] px-1.5 py-0.5 rounded-full mr-2 ${(s.side ?? 'SHORT') === 'LONG' ? 'bg-up/15 text-up' : 'bg-down/15 text-down'}`}>
                    {(s.side ?? 'SHORT') === 'LONG' ? '롱' : '숏'}
                  </span>
                  <span className="text-sm text-gray-200">{s.name}</span>
                  <span className="text-xs text-gray-500 ml-2">
                    RSI ≥ {s.conditions.rsi.min} / {CHANGE_TF_LABEL[s.conditions.priceChangeTimeframe ?? '24h']} +{s.conditions.priceChange24h.min}% 이상
                    {pullbackLabel(s.conditions, s.side) && <> / {pullbackLabel(s.conditions, s.side)}</>}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <span className={`text-xs ${s.enabled ? 'text-up' : 'text-gray-500'}`}>
                    {s.enabled ? '● 실행 중' : '○ 중지'}
                  </span>
                  <button onClick={() => handleToggle(s.id)} className="btn-ghost text-xs py-1">
                    {s.enabled ? '중지' : '시작'}
                  </button>
                  <button
                    onClick={() => handleStartEdit(s)}
                    className={`btn-ghost text-xs py-1 ${editingId === s.id ? 'text-accent' : ''}`}
                  >
                    {editingId === s.id ? '편집 중' : '수정'}
                  </button>
                  <button onClick={() => handleDelete(s.id)} className="btn-ghost text-xs py-1 text-down">삭제</button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
