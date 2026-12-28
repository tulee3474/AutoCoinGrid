import { UsdStats } from '../types';
import { fmtSignedPct } from '../utils/netPnl';

// 금액 기준 EV를 큰 숫자로 보여주는 타일 — 실제로 번 돈/잃은 돈과 일치하는 값이라 판정도 이 값으로 함.
// 거래별 % 평균은 그리드가 찬 거래(증거금 2~3배)의 손실을 가볍게 세므로 작은 글씨 참고값으로만 표시.
const usd = (v: number) => `${v >= 0 ? '+' : '-'}$${Math.abs(v).toFixed(2)}`;

// 판정용 EV: 금액 기준이 있으면 그 값, 없으면(옛 응답) 거래별 % 평균
export const headlineEv = (stats: UsdStats | undefined, pctEv: number) =>
  stats && stats.trades > 0 ? stats.evOnBasePct : pctEv;

export default function MoneyEv({ stats, pctEv, isNet = true }: { stats?: UsdStats; pctEv: number; isNet?: boolean }) {
  const hasUsd = !!stats && stats.trades > 0;
  const ev = headlineEv(stats, pctEv);
  // 부호가 갈리거나 차이가 크면 이유를 한 줄로 설명
  const gap = hasUsd && pctEv - ev > Math.max(1, Math.abs(pctEv) * 0.3);
  return (
    <div className="bg-surface rounded-lg p-4 text-center">
      <div className="text-xs text-gray-400">{hasUsd ? '금액 기준 EV (진입금 대비 거래당 순손익)' : isNet ? '순손익 EV' : '기댓값 EV'}</div>
      <div className={`text-3xl font-bold num mt-1 ${ev > 0 ? 'text-up' : 'text-down'}`}>{fmtSignedPct(ev)}</div>
      {hasUsd && (
        <>
          <div className="text-xs text-gray-300 num mt-1">
            거래당 {usd(stats!.avgUsdt)} · 합계 {usd(stats!.totalUsdt)} ({stats!.trades}건)
          </div>
          <div className="text-xs text-gray-500 num mt-1">참고: 거래별 % 평균 {fmtSignedPct(pctEv)}</div>
        </>
      )}
      {gap && (
        <div className="text-xs text-warn mt-1">
          그리드가 찬 뒤 손절된 거래는 증거금이 2~3배라, % 평균보다 실제 손익이 낮습니다
        </div>
      )}
    </div>
  );
}
