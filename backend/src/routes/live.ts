import { Router, Response } from 'express';
import { requireAuth, AuthRequest } from '../middleware/auth';
import { Side } from '../types';
import {
  startLiveScanner, stopLiveScanner, forceStopLiveScanner,
  isLiveRunning, isLiveStopping,
  getLiveLog, getLivePositionsEnriched, getLiveTradeLogs, getLiveTradeLogsPaginated, closeLivePositionManual,
  getLiveAccountInfo, getOpenPositionCosts
} from '../services/liveTrader';
import prisma from '../lib/prisma';
import { encrypt, decrypt } from '../lib/crypto';

const router = Router();
let broadcastFn: (data: unknown) => void = () => {};

function groupedWinRate(logs: { symbol: string; strategyName: string; exitReason: string; pnlUsdt: number; exitTime: Date }[]): number {
  if (logs.length === 0) return 0;
  const sorted = [...logs].sort((a, b) => a.exitTime.getTime() - b.exitTime.getTime());
  const groups: number[] = [];
  let i = 0;
  while (i < sorted.length) {
    let pnl = sorted[i].pnlUsdt;
    let j = i + 1;
    while (j < sorted.length &&
           sorted[j - 1].exitReason === 'stopLoss' &&
           sorted[j].symbol === sorted[j - 1].symbol &&
           sorted[j].strategyName === sorted[j - 1].strategyName) {
      pnl += sorted[j].pnlUsdt;
      j++;
    }
    groups.push(pnl);
    i = j;
  }
  const wins = groups.filter(p => p > 0).length;
  return groups.length > 0 ? wins / groups.length : 0;
}

export function setLiveBroadcast(fn: (data: unknown) => void) {
  broadcastFn = fn;
}

// GET /api/live/account — Binance 선물 지갑 현황
router.get('/account', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const info = await getLiveAccountInfo(req.userId!);
    res.json(info);
  } catch (e: any) {
    // 복호화 실패 시 진단 정보 함께 반환
    const apiErr = e.response?.data?.msg ?? e.message;
    let diag: Record<string, unknown> | undefined;
    if (apiErr?.includes('복호화') || apiErr?.includes('authenticate') || apiErr?.includes('state')) {
      const key = process.env.ENCRYPTION_KEY ?? '';
      let cycleOk = false; let cycleErr = '';
      try { const enc = encrypt('__t__'); cycleOk = decrypt(enc) === '__t__'; }
      catch (ce: any) { cycleErr = ce.message; }
      const user = await prisma.user.findUnique({ where: { id: req.userId } }).catch(() => null);
      const storedKey = user?.apiKey ?? null;
      let storedFmt = 'none'; let decOk = false; let decErr = '';
      if (storedKey) {
        const parts = storedKey.split(':');
        storedFmt = parts.length === 3
          ? `ok(iv=${parts[0].length} tag=${parts[1].length} enc=${parts[2].length})`
          : `bad(${parts.length} parts)`;
        try { decrypt(storedKey); decOk = true; } catch (de: any) { decErr = de.message; }
      }
      diag = { keyLen: key.length, keyValid: key.length >= 32, cycleOk, cycleErr: cycleErr || null, storedFmt, decOk, decErr: decErr || null };
    }
    res.status(500).json({ error: apiErr, diag });
  }
});

// GET /api/live/reconcile — 원금 점검: 지갑 잔고 − 청산 거래 순손익 − 보유 중 포지션이 이미 낸 펀딩·수수료
// (입출금이 없으면 이 값이 일정해야 함. 거래 기록이 지워졌거나 앱 밖에서 거래했으면 그만큼 어긋남)
router.get('/reconcile', requireAuth, async (req: AuthRequest, res: Response) => {
  const [account, open, agg] = await Promise.all([
    getLiveAccountInfo(req.userId!),
    getOpenPositionCosts(req.userId!),
    prisma.liveTradeLog.aggregate({ where: { userId: req.userId }, _sum: { pnlUsdt: true, fundingFee: true, commission: true }, _count: true }),
  ]);
  const closedNet = (agg._sum.pnlUsdt ?? 0) + (agg._sum.fundingFee ?? 0) + (agg._sum.commission ?? 0);
  const openCosts = open.funding + open.commission;
  const unsynced = await prisma.liveTradeLog.count({ where: { userId: req.userId, feesSynced: false } });
  res.json({
    walletBalance: account.totalWalletBalance, closedNet, closedTrades: agg._count,
    openFunding: open.funding, openCommission: open.commission, openPositions: open.positions, perPosition: open.perPosition,
    principal: account.totalWalletBalance - closedNet - openCosts,
    unsyncedTrades: unsynced,
  });
});

// GET /api/live/status
router.get('/status', requireAuth, async (req: AuthRequest, res: Response) => {
  const openCount = await prisma.livePosition.count({ where: { userId: req.userId } });
  res.json({
    running:     isLiveRunning(req.userId!),
    stopping:    isLiveStopping(req.userId!),
    openCount,
    totalTrades: await prisma.liveTradeLog.count({ where: { userId: req.userId } })
  });
});

// POST /api/live/start
router.post('/start', requireAuth, (req: AuthRequest, res: Response) => {
  const userId = req.userId!;
  // isLiveRunning은 "중지 예정"(포지션 정리 대기) 동안에도 true라서 그 상태까지 걸러버리면
  // 중지 예정을 취소하고 계속 실행할 방법이 없어짐 — stopping이 아닐 때만 "이미 실행 중"으로 조기 종료
  if (isLiveRunning(userId) && !isLiveStopping(userId)) {
    return res.json({ ok: true, message: '이미 실행 중' });
  }
  const wasStopping = isLiveStopping(userId);
  startLiveScanner(userId, broadcastFn);
  res.json({ ok: true, message: wasStopping ? '중지 예정 취소 — 계속 실행됩니다' : '실거래 스캐너 시작됨' });
});

// POST /api/live/stop — 중지 예정
router.post('/stop', requireAuth, (req: AuthRequest, res: Response) => {
  if (!isLiveRunning(req.userId!)) return res.json({ ok: true, message: '이미 중지됨' });
  stopLiveScanner(req.userId!, broadcastFn);
  res.json({ ok: true, message: '중지 예정으로 설정됨' });
});

// POST /api/live/force-stop — 즉시 중지
router.post('/force-stop', requireAuth, async (req: AuthRequest, res: Response) => {
  if (!isLiveRunning(req.userId!)) return res.json({ ok: true, message: '이미 중지됨' });
  await forceStopLiveScanner(req.userId!, broadcastFn);
  res.json({ ok: true, message: '즉시 중지 완료' });
});

// GET /api/live/strategy-stats — 전략별 승률
router.get('/strategy-stats', requireAuth, async (req: AuthRequest, res: Response) => {
  const allLogs = await prisma.liveTradeLog.findMany({
    where:   { userId: req.userId },
    orderBy: { exitTime: 'asc' },
    select:  { symbol: true, strategyName: true, exitReason: true, pnlUsdt: true, exitTime: true }
  });

  const byStrategy = new Map<string, typeof allLogs>();
  for (const log of allLogs) {
    if (!byStrategy.has(log.strategyName)) byStrategy.set(log.strategyName, []);
    byStrategy.get(log.strategyName)!.push(log);
  }

  const result: Record<string, { winRate: number; trades: number }> = {};
  for (const [name, logs] of byStrategy) {
    result[name] = { winRate: groupedWinRate(logs), trades: logs.length };
  }
  res.json(result);
});

// GET /api/live/stats — 전체 거래 통계 (페이퍼 지갑과 동등)
router.get('/stats', requireAuth, async (req: AuthRequest, res: Response) => {
  const logs = await prisma.liveTradeLog.findMany({
    where:   { userId: req.userId },
    orderBy: { exitTime: 'asc' },
    select:  { symbol: true, strategyName: true, exitReason: true, pnlUsdt: true, exitTime: true, fundingFee: true, commission: true, feesSynced: true }
  });
  // totalPnlUsdt = 순손익(가격 손익 + 펀딩피 + 수수료) — 바이낸스 지갑 잔고 변화와 맞추기 위함.
  // 가격 손익만 보면 펀딩피·수수료만큼 지갑과 계속 어긋나 "원금이 줄어든 것처럼" 보임
  const grossPnlUsdt    = logs.reduce((s, t) => s + t.pnlUsdt, 0);
  const totalFundingFee = logs.reduce((s, t) => s + t.fundingFee, 0);
  const totalCommission = logs.reduce((s, t) => s + t.commission, 0);
  const totalPnlUsdt    = grossPnlUsdt + totalFundingFee + totalCommission;
  const unsyncedTrades  = logs.filter(t => !t.feesSynced).length;
  const winRate         = groupedWinRate(logs);
  res.json({ totalTrades: logs.length, totalPnlUsdt, grossPnlUsdt, totalFundingFee, totalCommission, unsyncedTrades, winRate });
});

// GET /api/live/positions
router.get('/positions', requireAuth, async (req: AuthRequest, res: Response) => {
  // Binance positionRisk 실데이터로 PnL 계산 — 펀딩 피까지 반영해 Binance ROE%와 정확히 일치
  res.json(await getLivePositionsEnriched(req.userId!));
});

// GET /api/live/logs
router.get('/logs', requireAuth, async (req: AuthRequest, res: Response) => {
  const limit = parseInt((req.query.limit as string) || '50');
  res.json(await getLiveTradeLogs(req.userId!, limit));
});

// GET /api/live/logs/all — 전체 거래 로그 페이지네이션 조회 (limit 상한 없이 전체 이력 탐색용)
router.get('/logs/all', requireAuth, async (req: AuthRequest, res: Response) => {
  const page        = Math.max(1, parseInt((req.query.page as string) || '1'));
  const pageSize     = Math.min(200, Math.max(1, parseInt((req.query.pageSize as string) || '50')));
  const strategyName = (req.query.strategyName as string) || undefined;
  res.json(await getLiveTradeLogsPaginated(req.userId!, page, pageSize, strategyName));
});

// GET /api/live/scan-log
router.get('/scan-log', requireAuth, (req: AuthRequest, res: Response) => {
  res.json(getLiveLog(req.userId!));
});

// PATCH /api/live/logs/:id — 거래 로그 실현 손익 수동 보정
// (동기화 버그 등으로 exitReason/exitPrice/손익이 실제 바이낸스 기록과 다르게 저장된 경우
// 사용자가 직접 바로잡을 수 있게 함 — 실거래는 실제 자금이 이미 바이낸스 계좌에서 정산 완료된
// 상태라 잔고 조정 없이 순수하게 우리 쪽 기록만 고치면 됨)
router.patch('/logs/:id', requireAuth, async (req: AuthRequest, res: Response) => {
  const { exitPrice, exitReason, pnlPct, pnlUsdt } = req.body as {
    exitPrice?: number; exitReason?: string; pnlPct?: number; pnlUsdt?: number;
  };
  const log = await prisma.liveTradeLog.findFirst({ where: { id: req.params.id, userId: req.userId } });
  if (!log) return res.status(404).json({ error: '거래 로그 없음' });

  const validReasons = ['takeProfit', 'stopLoss', 'timeout', 'manual', 'signalReversal', 'rsiOverheat'];
  if (exitReason !== undefined && !validReasons.includes(exitReason)) {
    return res.status(400).json({ error: `exitReason은 ${validReasons.join('/')} 중 하나여야 합니다` });
  }

  const updated = await prisma.liveTradeLog.update({
    where: { id: log.id },
    data: {
      ...(exitPrice !== undefined ? { exitPrice } : {}),
      ...(exitReason !== undefined ? { exitReason } : {}),
      ...(pnlPct !== undefined ? { pnlPct } : {}),
      ...(pnlUsdt !== undefined ? { pnlUsdt } : {}),
    }
  });
  res.json(updated);
});

// DELETE /api/live/logs — 거래 로그 전체 삭제
router.delete('/logs', requireAuth, async (req: AuthRequest, res: Response) => {
  await prisma.liveTradeLog.deleteMany({ where: { userId: req.userId } });
  res.json({ ok: true });
});

// DELETE /api/live/position/:symbol?side=SHORT|LONG — 수동 청산
router.delete('/position/:symbol', requireAuth, async (req: AuthRequest, res: Response) => {
  const side = (req.query.side as Side) ?? 'SHORT';
  const ok = await closeLivePositionManual(req.userId!, req.params.symbol, side, broadcastFn);
  if (!ok) return res.status(404).json({ error: `포지션 없음: ${req.params.symbol}` });
  res.json({ ok: true });
});

// PATCH /api/live/position/:symbol/extend?side=SHORT|LONG — 청산(타임아웃) 시간 24시간 연장
router.patch('/position/:symbol/extend', requireAuth, async (req: AuthRequest, res: Response) => {
  const side = (req.query.side as Side) ?? 'SHORT';
  const pos = await prisma.livePosition.findFirst({ where: { userId: req.userId!, symbol: req.params.symbol, side } });
  if (!pos) return res.status(404).json({ error: `포지션 없음: ${req.params.symbol}` });

  const newExpiresAt = new Date(pos.expiresAt.getTime() + 24 * 3_600_000);
  await prisma.livePosition.update({ where: { id: pos.id }, data: { expiresAt: newExpiresAt } });
  res.json({ ok: true, expiresAt: newExpiresAt });
});

export default router;
