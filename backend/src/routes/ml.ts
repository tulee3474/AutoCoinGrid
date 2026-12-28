import { Router, Response } from 'express';
import { requireAuth, AuthRequest } from '../middleware/auth';
import prisma from '../lib/prisma';
import { Prisma } from '@prisma/client';
import { startTraining, getJob, strategyHash, MlFilterState, MlDataState, FEATURE_VER } from '../services/ml/trainer';
import { FEATURE_NAMES } from '../services/ml/features';
import { simOutdated } from '../services/ml/version';
import { forgetModel, forgetDecisions } from '../services/ml/filter';
import { summarizeDecisions, evaluatePendingDecisions, findActualEntries } from '../services/ml/decisionEval';
import { computeSkew } from '../services/ml/skew';

// ── AI 진입 필터 API ──────────────────────────────────────────
// 학습은 수 분 걸리는 백그라운드 작업 → POST로 시작하고 GET으로 진행 상황/결과를 폴링
const router = Router();

async function findStrategy(req: AuthRequest) {
  return prisma.strategy.findFirst({ where: { id: req.params.strategyId, userId: req.userId } });
}

// 모델 본체(트리)는 크고 화면에 불필요 → 메타/검증 결과만 내려줌
function publicState(row: any) {
  const f = row.mlFilter as MlFilterState | null;
  if (!f) return null;
  const { model: _model, ...rest } = f;
  return {
    ...rest,
    // 학습 후 전략 조건/매매 설정이 바뀌었으면 모델이 다른 전략 기준으로 학습된 것 → 재학습 권장
    stale: f.trainedFor !== strategyHash({ conditions: row.conditions, trade: row.trade, side: row.side }),
    // 서버 업데이트로 입력값 정의가 바뀌면 옛 모델은 실전에서 자동으로 꺼짐 → 재학습 필요
    outdated: f.featureNames.join(',') !== FEATURE_NAMES.join(','),
  };
}

// 저장된 학습 데이터 현황 (출처별 건수·기간) + 아직 학습 데이터로 안 넣은 실거래 건수
async function dataStatus(row: any) {
  const d = row.mlData as MlDataState | null;
  const groups = await prisma.mlSample.groupBy({
    by: ['source'], where: { strategyId: row.id },
    _count: { _all: true }, _min: { entryTime: true }, _max: { entryTime: true },
  });
  const g = (src: string) => {
    const x = groups.find(r => r.source === src);
    return { count: x?._count._all ?? 0, from: x?._min.entryTime?.getTime() ?? null, to: x?._max.entryTime?.getTime() ?? null };
  };
  const liveTrades = await prisma.liveTradeLog.count({ where: { userId: row.userId, strategyName: row.name, feesSynced: true } });
  return {
    state: d,
    backtest: g('backtest'),
    live: g('live'),
    liveTradesAvailable: liveTrades,
    configChanged: !!d?.configHash && d.configHash !== strategyHash({ conditions: row.conditions, trade: row.trade, side: row.side }),
    // 서버 업데이트로 입력값 또는 백테스트 규칙이 바뀜 → 다음 학습 때 처음부터 수집
    featureChanged: !!d?.configHash && (d.featureVer !== FEATURE_VER || simOutdated(d.simVer, row.trade)),
  };
}

// GET /api/ml/:strategyId — 필터 상태 + 학습 데이터 현황 + 학습 진행 상황
router.get('/:strategyId', requireAuth, async (req: AuthRequest, res: Response) => {
  const row = await findStrategy(req);
  if (!row) return res.status(404).json({ error: 'not found' });
  res.json({ filter: publicState(row), data: await dataStatus(row), job: getJob(row.id) });
});

// POST /api/ml/:strategyId/train { days, reset, includeLive, includeDecisions, liveWeight, target } — 학습 시작
// 저장된 데이터가 있으면 마지막 수집 이후분만 추가 수집 후 누적 전체로 학습 (reset=true면 처음부터)
router.post('/:strategyId/train', requireAuth, async (req: AuthRequest, res: Response) => {
  const row = await findStrategy(req);
  if (!row) return res.status(404).json({ error: 'not found' });
  const days = Math.min(365, Math.max(60, Number(req.body?.days) || 180));
  const liveWeight = Math.min(5, Math.max(1, Number(req.body?.liveWeight) || 2));
  try {
    res.json({ job: startTraining(req.userId!, row.id, {
      days, reset: req.body?.reset === true, includeLive: req.body?.includeLive !== false,
      includeDecisions: req.body?.includeDecisions !== false, liveWeight,
      target: req.body?.target === 'profit' ? 'profit' : req.body?.target === 'avoidLossUsd' ? 'avoidLossUsd' : 'avoidLoss',
      searchMode: req.body?.searchMode === 'thorough' ? 'thorough' : 'quick', mode: 'manual',
    }) });
  } catch (e: any) {
    res.status(409).json({ error: e.message });
  }
});

// GET /api/ml/:strategyId/samples.csv — 저장된 학습 데이터 내려받기 (분석용)
router.get('/:strategyId/samples.csv', requireAuth, async (req: AuthRequest, res: Response) => {
  const row = await findStrategy(req);
  if (!row) return res.status(404).json({ error: 'not found' });
  const rows = await prisma.mlSample.findMany({ where: { strategyId: row.id }, orderBy: { entryTime: 'asc' } });
  const head = ['source', 'symbol', 'entry_time', 'exit_time', 'net_pnl_pct', 'gross_pnl_pct', 'label', 'current_config', 'current_features', ...FEATURE_NAMES];
  const hash = strategyHash({ conditions: row.conditions, trade: row.trade, side: row.side });
  const lines = [head.join(',')];
  for (const r of rows) {
    lines.push([
      r.source, r.symbol, r.entryTime.toISOString(), r.exitTime.toISOString(),
      r.netPnlPct.toFixed(4), r.grossPnlPct.toFixed(4), r.netPnlPct > 0 ? 1 : 0,
      r.source === 'live' || r.configHash === hash ? 1 : 0,
      r.featureVer === FEATURE_VER ? 1 : 0,
      ...(r.features as (number | null)[]).map(v => (v === null ? '' : +v.toFixed(6))),
    ].join(','));
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="ml_samples_${row.id.slice(0, 8)}.csv"`);
  res.send(lines.join('\n'));
});

// PATCH /api/ml/:strategyId { applyPaper?, applyLive?, threshold?, autoUpdate? } — 사용 여부/기준 확률 변경 (다음 스캔부터 즉시 반영)
router.patch('/:strategyId', requireAuth, async (req: AuthRequest, res: Response) => {
  const row = await findStrategy(req);
  if (!row) return res.status(404).json({ error: 'not found' });
  const f = row.mlFilter as MlFilterState | null;
  if (!f) return res.status(400).json({ error: '먼저 학습하세요' });
  const next: MlFilterState = { ...f };
  if (typeof req.body?.applyPaper === 'boolean') next.applyPaper = req.body.applyPaper;
  if (typeof req.body?.applyLive  === 'boolean') next.applyLive  = req.body.applyLive;
  if (typeof req.body?.threshold === 'number') {
    if (!(req.body.threshold >= 0 && req.body.threshold <= 1)) return res.status(400).json({ error: 'threshold는 0~1' });
    next.threshold = req.body.threshold;
  }
  const data: any = {};
  if (typeof req.body?.autoUpdate === 'boolean') {
    const d = row.mlData as MlDataState | null;
    if (!d) return res.status(400).json({ error: '먼저 학습하세요' });
    // 켜는 시점을 기준으로 주기 계산 (켜자마자 바로 돌지 않게)
    data.mlData = { ...d, autoUpdate: req.body.autoUpdate, lastAuto: d.lastAuto ?? { at: Date.now(), ok: true, message: '자동 업데이트 켬' } };
  }
  const updated = await prisma.strategy.update({ where: { id: row.id }, data: { mlFilter: next as any, ...data } });
  res.json({ filter: publicState(updated) });
});

// DELETE /api/ml/:strategyId — 모델 삭제 (필터 해제)
router.delete('/:strategyId', requireAuth, async (req: AuthRequest, res: Response) => {
  const row = await findStrategy(req);
  if (!row) return res.status(404).json({ error: 'not found' });
  await prisma.$transaction([
    prisma.mlModel.deleteMany({ where: { strategyId: row.id } }),
    prisma.strategy.update({ where: { id: row.id }, data: { mlFilter: Prisma.DbNull } }),
  ]);
  forgetModel(row.id);
  res.json({ ok: true });
});

// ── AI 판정 기록 (실전 검증) ─────────────────────────────────────
// 큰 JSON(features, trade)은 목록에서 제외 — CSV에서만
const DECISION_LIST_FIELDS = {
  id: true, target: true, symbol: true, side: true, decidedAt: true, price: true, prob: true, threshold: true, pass: true,
  mlTarget: true, lossCutPct: true, modelTrainedAt: true, evalStatus: true, evalAt: true,
  simExitPrice: true, simExitTime: true, simExitReason: true, simGrids: true, simNetPnlPct: true, simGrossPnlPct: true,
  good: true, correct: true, skipReason: true,
} as const;

function decisionWhere(strategyId: string, q: any) {
  const where: any = { strategyId };
  if (q.showSkipped !== '1') where.skipReason = null;   // 기본: 보유 중 중복 판정 제외
  if (q.target === 'paper' || q.target === 'live') where.target = q.target;
  return where;
}

// GET /api/ml/:strategyId/decisions?target=all|paper|live — 요약(전체 기간) + 최근 300건
router.get('/:strategyId/decisions', requireAuth, async (req: AuthRequest, res: Response) => {
  const row = await findStrategy(req);
  if (!row) return res.status(404).json({ error: 'not found' });
  const where = decisionWhere(row.id, req.query);
  // 요약은 항상 정상 판정만 (보유 중 중복 판정은 같은 거래를 여러 번 세게 됨)
  const all = await prisma.mlDecision.findMany({
    where: { ...where, skipReason: null }, select: { pass: true, evalStatus: true, correct: true, good: true, simNetPnlPct: true, prob: true },
  });
  const skipped = await prisma.mlDecision.count({ where: { strategyId: row.id, skipReason: { not: null } } });
  const rows = await prisma.mlDecision.findMany({ where, orderBy: { decidedAt: 'desc' }, take: 300, select: DECISION_LIST_FIELDS });
  const actual = await findActualEntries(req.userId!, rows);
  res.json({
    summary: { ...summarizeDecisions(all), skipped },
    rows: rows.map(r => ({
      ...r, decidedAt: r.decidedAt.getTime(), evalAt: r.evalAt?.getTime() ?? null, simExitTime: r.simExitTime?.getTime() ?? null,
      actual: actual.get(r.id) ?? null,
    })),
  });
});

// 학습 중에는 데이터를 지우지 않음 (학습이 읽는 도중 지우면 결과가 어긋남)
const trainingNow = (strategyId: string) => getJob(strategyId)?.status === 'running';

// DELETE /api/ml/:strategyId/decisions?before=<ms>&target=paper|live — AI 판정 기록 삭제
// before 없으면 전체, 있으면 그 시각 이전 판정만. 설정·코드가 잘못됐던 기간의 기록 정리용
// (판정 기록은 통계·학습(AI 판정 기록도 학습)·입력값 점검에 쓰이므로 지우면 다음 계산부터 빠짐)
router.delete('/:strategyId/decisions', requireAuth, async (req: AuthRequest, res: Response) => {
  const row = await findStrategy(req);
  if (!row) return res.status(404).json({ error: 'not found' });
  if (trainingNow(row.id)) return res.status(409).json({ error: '학습 중에는 삭제할 수 없습니다 — 학습이 끝난 뒤 다시 시도하세요' });
  const where: any = { strategyId: row.id };
  if (req.query.target === 'paper' || req.query.target === 'live') where.target = req.query.target;
  const before = Number(req.query.before);
  if (Number.isFinite(before) && before > 0) where.decidedAt = { lt: new Date(before) };
  const r = await prisma.mlDecision.deleteMany({ where });
  forgetDecisions(row.id);
  res.json({ deleted: r.count });
});

// DELETE /api/ml/:strategyId/decisions/:decisionId — 판정 기록 1건 삭제
router.delete('/:strategyId/decisions/:decisionId', requireAuth, async (req: AuthRequest, res: Response) => {
  const row = await findStrategy(req);
  if (!row) return res.status(404).json({ error: 'not found' });
  if (trainingNow(row.id)) return res.status(409).json({ error: '학습 중에는 삭제할 수 없습니다 — 학습이 끝난 뒤 다시 시도하세요' });
  const r = await prisma.mlDecision.deleteMany({ where: { id: req.params.decisionId, strategyId: row.id } });
  forgetDecisions(row.id);
  res.json({ deleted: r.count });
});

// DELETE /api/ml/:strategyId/data — 저장된 학습 데이터 전체 삭제 (백테스트·실거래 표본 + 수집 상태)
// 학습된 모델·판정 기록은 그대로. 다음 학습은 처음부터 다시 수집
router.delete('/:strategyId/data', requireAuth, async (req: AuthRequest, res: Response) => {
  const row = await findStrategy(req);
  if (!row) return res.status(404).json({ error: 'not found' });
  if (trainingNow(row.id)) return res.status(409).json({ error: '학습 중에는 삭제할 수 없습니다 — 학습이 끝난 뒤 다시 시도하세요' });
  // 학습 설정(목표·옵션·자동 업데이트)은 유지하고 수집 진행 상태만 지움 → 다음 학습이 처음부터 수집.
  // 자동 업데이트 주기는 지금부터 다시 셈 (지우자마자 자동 학습이 바로 돌지 않게)
  const d = row.mlData as MlDataState | null;
  const keep = d ? {
    target: d.target, includeLive: d.includeLive, includeDecisions: d.includeDecisions, liveWeight: d.liveWeight,
    searchMode: d.searchMode, autoUpdate: d.autoUpdate, autoEveryDays: d.autoEveryDays,
    lastAuto: { at: Date.now(), ok: true, message: '학습 데이터 삭제됨 — 다음 학습 때 처음부터 수집' },
  } : null;
  const [r] = await prisma.$transaction([
    prisma.mlSample.deleteMany({ where: { strategyId: row.id } }),
    prisma.strategy.update({ where: { id: row.id }, data: { mlData: keep ? (keep as any) : Prisma.DbNull } }),
  ]);
  res.json({ deleted: r.count });
});

// POST /api/ml/:strategyId/decisions/evaluate — 평가 지금 실행 (보통은 1시간마다 자동)
router.post('/:strategyId/decisions/evaluate', requireAuth, async (req: AuthRequest, res: Response) => {
  const row = await findStrategy(req);
  if (!row) return res.status(404).json({ error: 'not found' });
  res.json(await evaluatePendingDecisions(50));
});

// GET /api/ml/:strategyId/skew — 학습–실전 입력값 차이 점검 (같은 신호의 판정 기록 vs 백테스트 표본)
router.get('/:strategyId/skew', requireAuth, async (req: AuthRequest, res: Response) => {
  const row = await findStrategy(req);
  if (!row) return res.status(404).json({ error: 'not found' });
  const hash = strategyHash({ conditions: row.conditions, trade: row.trade, side: row.side });
  const d = row.mlData as MlDataState | null;
  const interval = (row.conditions as any)?.rsi?.timeframe || '1h';
  res.json(await computeSkew(row.id, hash, interval, d?.collectedUntil ?? 0));
});

// GET /api/ml/:strategyId/decisions.csv — 판정 기록 전체 (입력값 포함, 분석용)
router.get('/:strategyId/decisions.csv', requireAuth, async (req: AuthRequest, res: Response) => {
  const row = await findStrategy(req);
  if (!row) return res.status(404).json({ error: 'not found' });
  const rows = await prisma.mlDecision.findMany({ where: decisionWhere(row.id, req.query) });
  rows.sort((a, b) => a.decidedAt.getTime() - b.decidedAt.getTime());   // JSON 컬럼 포함 조회라 DB 정렬 대신 메모리 정렬
  const head = ['decided_at', 'target', 'symbol', 'side', 'price', 'ai_score', 'threshold', 'decision', 'ml_target', 'loss_cut_pct',
    'eval_status', 'sim_exit_reason', 'sim_exit_time', 'sim_exit_price', 'sim_grids', 'sim_net_pnl_pct', 'sim_gross_pnl_pct', 'good', 'ai_correct', ...FEATURE_NAMES];
  const b = (v: boolean | null) => (v === null ? '' : v ? 1 : 0);
  const lines = [head.join(',')];
  for (const r of rows) {
    const feats = (r.features as (number | null)[]) ?? [];
    lines.push([
      r.decidedAt.toISOString(), r.target, r.symbol, r.side, r.price, r.prob.toFixed(4), r.threshold.toFixed(4), r.pass ? 'pass' : 'block',
      r.mlTarget, r.lossCutPct ?? '', r.evalStatus, r.simExitReason ?? '', r.simExitTime?.toISOString() ?? '', r.simExitPrice ?? '',
      r.simGrids ?? '', r.simNetPnlPct?.toFixed(4) ?? '', r.simGrossPnlPct?.toFixed(4) ?? '', b(r.good), b(r.correct),
      ...FEATURE_NAMES.map((_, i) => (feats[i] === null || feats[i] === undefined ? '' : +feats[i]!.toFixed(6))),
    ].join(','));
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="ml_decisions_${row.id.slice(0, 8)}.csv"`);
  res.send(lines.join('\n'));
});

export default router;
