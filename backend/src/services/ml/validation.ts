import { trainGbdtAsync, predictGbdt, auc, DEFAULT_PARAMS } from './gbdt';

// ── 반복 검증 (walk-forward) ────────────────────────────────────
// 최근 30% 한 구간의 AUC만으로는 운과 실력을 구분할 수 없음 (진 거래 40건이면 오차가 ±0.1).
// 과거로 학습 → 바로 다음 구간 검증을 5번 반복해, 여러 시기에 걸쳐 구분력이 유지되는지 확인.
//   · 파라미터는 기본값 고정 — 탐색으로 고른 값을 쓰면 그 탐색에 쓴 구간의 점수가 부풀려짐
//   · 검증 구간 시작 전에 끝나지 않은 거래는 학습에서 제외 (결과에 미래 가격이 들어 있음)
//   · AUC는 같은 구간 안의 거래끼리만 비교 (구간마다 승률·점수 수준이 달라 섞으면 왜곡됨)
//   · 신뢰구간은 날짜 단위로 재추출 — 같은 날 함께 급등한 코인들은 결과가 비슷해 독립 표본이 아님

export interface ValSample { x: number[]; y: number; t: number; end: number; w: number }
export interface WalkForward {
  auc: number;
  lo: number;            // 95% 신뢰구간
  hi: number;
  folds: { from: number; n: number; bad: number; auc: number }[];
}

export const WF_FOLDS = 5;
const WF_START = 0.4;
const DAY = 86_400_000;

// 기준 시각 전에 결과까지 확정된 표본만 (미래 정보 차단)
export const purge = <T extends { end: number }>(train: T[], testFrom: number): T[] => train.filter(s => s.end < testFrom);

// 구간별 AUC를 비교 쌍 수로 가중 평균
function stratifiedAuc(folds: { p: number[]; y: number[] }[]): number {
  let num = 0, den = 0;
  for (const f of folds) {
    const pos = f.y.reduce((a, b) => a + b, 0), pairs = pos * (f.y.length - pos);
    if (pairs > 0) { num += auc(f.p, f.y) * pairs; den += pairs; }
  }
  return den > 0 ? num / den : 0.5;
}

/** @param samples 시간순 정렬된 표본. 유효한 구간이 없으면 null */
export async function walkForward(samples: ValSample[], onFold?: (done: number) => void): Promise<WalkForward | null> {
  const n = samples.length, step = (1 - WF_START) / WF_FOLDS;
  const folds: WalkForward['folds'] = [];
  const preds: { p: number[]; y: number[]; days: number[][] }[] = [];
  for (let k = 0; k < WF_FOLDS; k++) {
    const a = Math.floor(n * (WF_START + step * k)), b = k === WF_FOLDS - 1 ? n : Math.floor(n * (WF_START + step * (k + 1)));
    const te = samples.slice(a, b);
    onFold?.(k + 1);
    if (te.length === 0) continue;
    const tr = purge(samples.slice(0, a), te[0].t);
    const y = te.map(s => s.y), bad = y.filter(v => v === 0).length;
    if (bad === 0 || bad === y.length || new Set(tr.map(s => s.y)).size < 2) continue;   // 한쪽 결과뿐이면 AUC를 정의할 수 없음
    const m = await trainGbdtAsync(tr.map(s => s.x), tr.map(s => s.y), DEFAULT_PARAMS, tr.map(s => s.w));
    const p = te.map(s => predictGbdt(m, s.x));
    const byDay = new Map<number, number[]>();
    te.forEach((s, i) => { const d = Math.floor(s.t / DAY); (byDay.get(d) ?? byDay.set(d, []).get(d)!).push(i); });
    preds.push({ p, y, days: [...byDay.values()] });
    folds.push({ from: te[0].t, n: te.length, bad, auc: +auc(p, y).toFixed(3) });
  }
  if (preds.length === 0) return null;

  let seed = 17;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const boots: number[] = [];
  for (let b = 0; b < 500; b++) {
    boots.push(stratifiedAuc(preds.map(f => {
      const idx = f.days.flatMap(() => f.days[Math.floor(rnd() * f.days.length)]);
      return { p: idx.map(i => f.p[i]), y: idx.map(i => f.y[i]) };
    })));
    if (b % 50 === 49) await new Promise(r => setImmediate(r));   // 실거래 처리에 양보
  }
  boots.sort((a, b) => a - b);
  return { auc: +stratifiedAuc(preds).toFixed(3), lo: +boots[12].toFixed(3), hi: +boots[487].toFixed(3), folds };
}

/** 반복 검증 통과 조건. 통과하지 못한 이유 목록을 돌려줌 (빈 배열 = 통과) */
export function walkForwardIssues(wf: WalkForward | null): string[] {
  if (!wf || wf.folds.length < WF_FOLDS - 1) return ['반복 검증을 할 만큼 데이터가 충분하지 않음'];
  const out: string[] = [];
  const good = wf.folds.filter(f => f.auc > 0.5).length;
  if (wf.lo <= 0.5) out.push(`반복 검증 AUC ${wf.auc.toFixed(2)} (오차 범위 ${wf.lo.toFixed(2)}~${wf.hi.toFixed(2)}) — 동전 던지기(0.5)와 구분되지 않음`);
  if (good < WF_FOLDS - 1) out.push(`${wf.folds.length}개 구간 중 ${good}개에서만 0.5를 넘음 — 시기에 따라 결과가 뒤집힘`);
  return out;
}
