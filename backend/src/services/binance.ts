import axios, { AxiosInstance } from 'axios';
import { AsyncLocalStorage } from 'async_hooks';
import crypto from 'crypto';
import { Kline } from '../types';
import { getAllMarkPrices, isMarkPriceStreamHealthy } from './binanceMarketStream';
import { calcIsolatedLiquidationPrice } from './gridUtils';

export interface LeverageBracket {
  bracket: number;
  initialLeverage: number;
  notionalCap: number;
  notionalFloor: number;
  maintMarginRatio: number;
  cum: number;
}

const SPOT_BASE = 'https://api.binance.com';
const FUTURES_BASE = 'https://fapi.binance.com';
const TESTNET_FUTURES = 'https://testnet.binancefuture.com';

// "Way too many requests; IP(x.x.x.x) banned until 1782784293771. ..." 메시지에서 차단 해제 시각 추출
const BAN_UNTIL_RE = /banned until (\d+)/;

// ── 요청량 측정 (로그 전용) ─────────────────────────────────────
const usageCounts = new Map<string, number>();
let lastUsedWeight = '-';
function recordApiUsage(kind: 'spot' | 'futures', url: string | undefined, headers: any) {
  const key = `${kind}:${(url ?? '').split('?')[0]}`;
  usageCounts.set(key, (usageCounts.get(key) ?? 0) + 1);
  const w = headers?.['x-mbx-used-weight-1m'];
  if (w !== undefined) lastUsedWeight = `${kind}=${w}`;
  if (kind === 'futures' && w !== undefined) {
    const used = parseInt(w, 10);
    const minute = Math.floor(Date.now() / 60_000);
    if (Number.isFinite(used)) {
      if (futuresWeight.minute !== minute) futuresWeight = { minute, used };
      else futuresWeight.used = Math.max(futuresWeight.used, used);
    }
  }
}

// ── 선물 IP weight 예산 (대량 조회용 페이싱) ─────────────────────
// 바이낸스 선물 IP 한도는 분(정각 기준 1분 창)당 weight 2400. 전략 검증처럼 코인 수백 개의 캔들
// 1500개(weight 10)를 한꺼번에 받으면 10초 만에 한도를 넘어 429 → 모든 선물 요청이 잠시 막혀
// 남은 코인이 결과에서 조용히 빠지고(실행할 때마다 표본이 달라져 EV가 크게 흔들림) 실거래 스캐너 요청까지 막힘.
// 대량 조회는 요청 전에 이 예산을 받아 cap까지만 쓰고, 나머지는 실거래/스캐너 몫으로 남겨둠.
// used = 바이낸스 응답 헤더(x-mbx-used-weight-1m) 값과, 아직 응답 안 온 요청의 예약분 중 큰 값
let futuresWeight = { minute: 0, used: 0 };
export const BULK_FUTURES_WEIGHT_CAP = 1400;

// ── 대량 조회끼리의 우선순위 ─────────────────────────────────────
// AI 학습(수십 분)과 사용자가 화면에서 기다리는 전략 검증(몇 분)이 겹치면 한도를 나눠 써 검증이 크게 늦어짐.
// 기다리는 작업이 있는 동안에는 runInBackground로 실행한 작업의 몫을 줄인다 (멈추지는 않음)
const backgroundWork = new AsyncLocalStorage<boolean>();
let foregroundJobs = 0;
const YIELD_WEIGHT_CAP = 400;
const YIELD_FUNDING_CALLS = 100;
const mustYield = () => foregroundJobs > 0 && backgroundWork.getStore() === true;
export const runInBackground = <T>(fn: () => T): T => backgroundWork.run(true, fn);
export async function runInForeground<T>(fn: () => Promise<T>): Promise<T> {
  foregroundJobs++;
  try { return await fn(); } finally { foregroundJobs--; }
}

// ── /futures/data/* (미결제약정·롱숏비율 이력) 전용 한도 ─────────────
// 이 엔드포인트들은 weight와 별개로 IP당 5분 1000회 제한 → 자체적으로 분당 150회까지만 사용
const dataCallTimes: number[] = [];
const DATA_CALLS_PER_MIN = 150;
async function acquireDataSlot(): Promise<void> {
  for (;;) {
    const now = Date.now();
    while (dataCallTimes.length > 0 && now - dataCallTimes[0] > 60_000) dataCallTimes.shift();
    if (dataCallTimes.length < DATA_CALLS_PER_MIN) { dataCallTimes.push(now); return; }
    await new Promise(r => setTimeout(r, dataCallTimes[0] + 60_000 - now + 50));
  }
}

// 시계열 한 점 (t = 바이낸스 timestamp, v = 값)
export interface SeriesRow { t: number; v: number }
// 바이낸스는 이 데이터를 최근 30일치만 제공
export const FUTURES_DATA_RETENTION_MS = 29.5 * 86_400_000;

export function klinesWeight(limit: number): number {
  if (limit < 100) return 1;
  if (limit < 500) return 2;
  if (limit <= 1000) return 5;
  return 10;
}

export async function acquireFuturesWeight(weight: number, cap = BULK_FUTURES_WEIGHT_CAP): Promise<void> {
  for (;;) {
    const now = Date.now();
    const bannedUntil = BinanceService.getFuturesBannedUntil();
    if (now < bannedUntil) { await new Promise(r => setTimeout(r, bannedUntil - now + 500)); continue; }
    const minute = Math.floor(now / 60_000);
    if (futuresWeight.minute !== minute) futuresWeight = { minute, used: 0 };
    if (futuresWeight.used + weight <= (mustYield() ? Math.min(cap, YIELD_WEIGHT_CAP) : cap)) { futuresWeight.used += weight; return; }
    // 이번 분 예산 소진 → 다음 분 시작(+여유 1초)까지 대기
    await new Promise(r => setTimeout(r, (minute + 1) * 60_000 - now + 1000));
  }
}
setInterval(() => {
  const total = [...usageCounts.values()].reduce((a, b) => a + b, 0);
  if (total > 0) {
    const top = [...usageCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
    console.log(`[BinanceUsage] 최근 60초 요청 ${total}회 | 바이낸스 사용 weight(1m) ${lastUsedWeight} | 상위: ${top.map(([k, v]) => `${k}×${v}`).join(', ')}`);
  }
  usageCounts.clear();
}, 60_000).unref();

export interface FundingRateRow {
  fundingTime: number;
  fundingRate: number;        // 예: -0.0075 = -0.75%
  markPrice: number | null;   // 오래된 데이터는 비어있을 수 있음
}

export class BinanceService {
  private apiKey: string;
  private apiSecret: string;
  private futuresBase: string;
  private spotClient: AxiosInstance;
  private futuresClient: AxiosInstance;
  private futuresSymbolsCache: Set<string> | null = null;
  private futuresSymbolsCachedAt = 0;
  private futuresOnboardDatesCache: Map<string, number> | null = null;
  private futuresOnboardDatesCachedAt = 0;
  private klinesCache = new Map<string, { data: Kline[]; ts: number }>();
  // 기존 50초(스캔 사이클 60초보다 짧음)는 사이클마다 항상 캐시가 만료돼 매번 재호출되는
  // 결과를 낳았음 — 후보 코인이 수백 개인 전략이 여러 개면 이 재호출만으로 weight가 크게 소모됨.
  // 60초보다 살짝 길게 잡아 최소한 인접 사이클끼리는 캐시를 재사용하도록 함
  private static readonly KLINES_CACHE_TTL = 90_000;

  // 1d/4h처럼 느리게 바뀌는 캔들은 매 스캔 사이클(60s)마다 새로 받을 필요가 없음 —
  // 짧은 캐시로는 다음 사이클 전에 항상 만료돼 매번 재호출되므로, 긴 타임프레임은 캐시를 더 길게 유지
  // 1h는 진행 중인 봉 가격을 쓰는 지표라 최대 5분 늦게 반응할 수 있음 (신호 품질은 거의 동일, 재조회 대폭 감소)
  private static klinesCacheTtlFor(interval: string, limit = 0): number {
    // 1000개 초과(백테스트/전략 검증용 장기 이력)는 스캐너가 쓰지 않고, 수십~수백 일 이력에서 최근 캔들
    // 몇 개 차이는 결과에 영향이 미미 — 30분 캐시로 반복 검증/비교 시 weight 10짜리 재조회를 흡수
    if (limit > 1000) return 1_800_000;
    if (interval === '1d') return 600_000;
    if (interval === '4h' || interval === '1h') return 300_000;
    return BinanceService.KLINES_CACHE_TTL;
  }
  private futuresTickersCache: { data: any[]; ts: number } | null = null;
  private static readonly TICKERS_CACHE_TTL = 50_000;
  private futuresKlinesInflight = new Map<string, Promise<Kline[]>>();
  private futuresTickersInflight: Promise<any[]> | null = null;
  private futuresPremiumIndexCache: { data: any[]; ts: number } | null = null;
  // 프론트엔드 시세 갱신 주기(10초)보다 짧게 — 그보다 길면 "N초 후 갱신" UI가 실제로는 갱신 안 된 값을 보여주게 됨
  private static readonly PREMIUM_INDEX_CACHE_TTL = 8_000;
  private futuresPremiumIndexInflight: Promise<any[]> | null = null;

  // IP 차단은 인스턴스가 아니라 실제 서버 IP 단위로 걸리므로 static으로 전체 인스턴스(유저별 거래용 + 스캐너용 싱글톤) 공유
  private static spotBannedUntil = 0;
  private static futuresBannedUntil = 0;
  // 로그에서 완전 차단(418)과 일시 제한(429)을 구분해 보여주기 위한 사유 기록
  private static spotBanReason: '418' | '429' | null = null;
  private static futuresBanReason: '418' | '429' | null = null;

  constructor(apiKey?: string, apiSecret?: string) {
    this.apiKey    = apiKey    ?? '';
    this.apiSecret = apiSecret ?? '';
    this.futuresBase = process.env.USE_TESTNET === 'true' ? TESTNET_FUTURES : FUTURES_BASE;

    this.spotClient = axios.create({ baseURL: SPOT_BASE, timeout: 10000 });
    this.futuresClient = axios.create({
      baseURL: this.futuresBase,
      timeout: 10000,
      headers: { 'X-MBX-APIKEY': this.apiKey }
    });

    this.installBanGuard(this.spotClient, 'spot');
    this.installBanGuard(this.futuresClient, 'futures');
    this.installUsageMeter(this.spotClient, 'spot');
    this.installUsageMeter(this.futuresClient, 'futures');
  }

  // 요청량 측정 — 로그 전용, 요청 동작은 바꾸지 않음. 60초마다 엔드포인트별 호출 수와
  // 바이낸스가 응답 헤더로 알려주는 분당 사용 weight를 [BinanceUsage] 로그로 남김
  private installUsageMeter(client: AxiosInstance, kind: 'spot' | 'futures') {
    client.interceptors.response.use(
      res => { recordApiUsage(kind, res.config?.url, res.headers); return res; },
      err => { if (err.response) recordApiUsage(kind, err.response.config?.url, err.response.headers); return Promise.reject(err); }
    );
  }

  // 418 차단 응답을 감지해 해제 시각까지 동일 IP의 모든 후속 요청을 네트워크 호출 없이 즉시 실패시킴
  // (차단 중 계속 요청을 보내면 차단이 더 길어질 위험 + 불필요한 로그 스팸 방지)
  private installBanGuard(client: AxiosInstance, kind: 'spot' | 'futures') {
    client.interceptors.request.use(config => {
      const bannedUntil = kind === 'spot' ? BinanceService.spotBannedUntil : BinanceService.futuresBannedUntil;
      if (Date.now() < bannedUntil) {
        const reason = (kind === 'spot' ? BinanceService.spotBanReason : BinanceService.futuresBanReason);
        const label  = reason === '429' ? '일시 제한' : 'IP 차단';
        return Promise.reject(new Error(
          `Binance ${kind === 'spot' ? 'Spot' : 'Futures'} ${label} 중 — 해제 예정: ${new Date(bannedUntil).toLocaleTimeString('ko-KR', { hour12: false, timeZone: 'Asia/Seoul' })}`
        ));
      }
      return config;
    });
    client.interceptors.response.use(
      res => res,
      err => {
        const status = err.response?.status;
        const msg = err.response?.data?.msg as string | undefined;
        const match = msg && BAN_UNTIL_RE.exec(msg);

        if (match) {
          // 418: 완전 차단 — 응답에 명시된 해제 시각을 그대로 사용
          const until = parseInt(match[1], 10);
          if (kind === 'spot') { BinanceService.spotBannedUntil = until; BinanceService.spotBanReason = '418'; }
          else { BinanceService.futuresBannedUntil = until; BinanceService.futuresBanReason = '418'; }
        } else if (status === 429) {
          // 429: 완전 차단 전 단계 경고 — 무시하고 계속 요청하면 418 완전 차단으로 악화됨.
          // Retry-After 헤더(초) 만큼, 없으면 기본 10초 동안 이 IP의 후속 요청을 스스로 멈춤
          const retryAfterSec = parseInt(err.response?.headers?.['retry-after'] ?? '', 10);
          const throttleMs = (Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec : 10) * 1000;
          const until = Date.now() + throttleMs;
          if (kind === 'spot') {
            if (until > BinanceService.spotBannedUntil) { BinanceService.spotBannedUntil = until; BinanceService.spotBanReason = '429'; }
          } else {
            if (until > BinanceService.futuresBannedUntil) { BinanceService.futuresBannedUntil = until; BinanceService.futuresBanReason = '429'; }
          }
        }
        return Promise.reject(err);
      }
    );
  }

  private sign(params: Record<string, string | number>): string {
    const query = new URLSearchParams(params as Record<string, string>).toString();
    return crypto.createHmac('sha256', this.apiSecret).update(query).digest('hex');
  }

  private signedParams(params: Record<string, string | number> = {}) {
    const withTimestamp = { ...params, timestamp: Date.now() };
    const signature = this.sign(withTimestamp);
    return { ...withTimestamp, signature };
  }

  // ── 퍼블릭 API ──────────────────────────────────────────────

  async getKlines(symbol: string, interval: string, limit = 500, startTime?: number): Promise<Kline[]> {
    // startTime 지정 시(과거 구간 조회)는 캐시 대상 아님 — 스캐너의 "최근 N개" 조회만 캐시
    const cacheKey = !startTime ? `${symbol}|${interval}|${limit}` : null;
    if (cacheKey) {
      const cached = this.klinesCache.get(cacheKey);
      if (cached && Date.now() - cached.ts < BinanceService.KLINES_CACHE_TTL) return cached.data;
    }

    const params: Record<string, any> = { symbol, interval, limit };
    if (startTime) params.startTime = startTime;
    let res;
    try {
      res = await this.spotClient.get('/api/v3/klines', { params });
    } catch (e: any) {
      // 429: Rate limit → 5초 대기 후 1회 재시도
      if (e.response?.status === 429) {
        await new Promise(r => setTimeout(r, 5000));
        res = await this.spotClient.get('/api/v3/klines', { params });
      } else {
        throw e;
      }
    }
    const data: Kline[] = res.data.map((k: any[]) => ({
      openTime: k[0], open: +k[1], high: +k[2], low: +k[3],
      close: +k[4], volume: +k[5], closeTime: k[6], takerBuyVolume: +k[9]
    }));
    if (cacheKey) this.klinesCache.set(cacheKey, { data, ts: Date.now() });
    return data;
  }

  async getKlinesSince(symbol: string, interval: string, startTime: number): Promise<Kline[]> {
    const { data } = await this.spotClient.get('/api/v3/klines', {
      params: { symbol, interval, startTime, limit: 1500 }
    });
    return data.map((k: any[]) => ({
      openTime: k[0], open: +k[1], high: +k[2], low: +k[3],
      close: +k[4], volume: +k[5], closeTime: k[6], takerBuyVolume: +k[9]
    }));
  }

  // startTime부터 현재까지 모든 캔들을 1500개씩 페이지네이션으로 수집
  async getKlinesPaged(symbol: string, interval: string, startTime: number): Promise<Kline[]> {
    const all: Kline[] = [];
    let from = startTime;
    while (true) {
      const { data } = await this.spotClient.get('/api/v3/klines', {
        params: { symbol, interval, startTime: from, limit: 1500 }
      });
      const batch: Kline[] = data.map((k: any[]) => ({
        openTime: k[0], open: +k[1], high: +k[2], low: +k[3],
        close: +k[4], volume: +k[5], closeTime: k[6], takerBuyVolume: +k[9]
      }));
      all.push(...batch);
      if (batch.length < 1500) break;
      from = batch[batch.length - 1].closeTime + 1;
    }
    return all;
  }

  // ── 과거 펀딩비 (백테스트 순손익 계산용) ───────────────────────
  // /fapi/v1/fundingRate는 일반 weight 한도와 별개로 IP당 5분 500회 제한이 있어 아주 보수적으로 사용:
  //  - 지난 펀딩비는 바뀌지 않으므로 심볼별로 1시간 캐시 (같은 전략 반복 검증/비교 화면에서 재호출 없음)
  //  - 동시 요청 공유(inflight) + 최근 5분 호출 수가 FUNDING_CALLS_PER_5M를 넘으면 조회 생략(null) →
  //    호출부는 해당 거래를 "펀딩 미반영"으로 표시하고 계속 진행 (한도 초과로 IP가 막히는 것보다 안전)
  private static fundingCache = new Map<string, { from: number; rows: FundingRateRow[]; ts: number }>();
  private static fundingInflight = new Map<string, Promise<FundingRateRow[] | null>>();
  private static fundingCallTimes: number[] = [];
  private static readonly FUNDING_CACHE_TTL = 3_600_000;
  private static readonly FUNDING_CALLS_PER_5M = 300;   // 바이낸스 한도 500 중 여유 두고 사용
  private static readonly FUNDING_MAX_PAGES = 8;        // 1시간 주기 코인 × 4h봉 백테스트(250일)도 커버

  // waitIfBusy: AI 필터 학습처럼 시간이 걸려도 펀딩이 빠지면 안 되는 작업용 — 5분 상한에 걸리면 생략 대신 대기
  async getFundingRateHistory(symbol: string, startTime: number, waitIfBusy = false): Promise<FundingRateRow[] | null> {
    if (waitIfBusy) {
      for (;;) {
        const now = Date.now();
        BinanceService.fundingCallTimes = BinanceService.fundingCallTimes.filter(t => now - t < 300_000);
        // 여러 페이지가 필요할 수 있어 페이지 상한만큼 여유가 생길 때까지 대기
        const limit = mustYield() ? YIELD_FUNDING_CALLS : BinanceService.FUNDING_CALLS_PER_5M;
        if (BinanceService.fundingCallTimes.length + BinanceService.FUNDING_MAX_PAGES <= limit) break;
        // 양보 중이면 기다리는 작업이 끝났는지 자주 확인
        const wait = BinanceService.fundingCallTimes[0] + 300_000 - now + 500;
        await new Promise(r => setTimeout(r, Math.max(1000, mustYield() ? Math.min(wait, 10_000) : wait)));
      }
    }
    return this.getFundingRateHistoryInner(symbol, startTime);
  }

  // 장기 구간 캔들 (startTime ~ 현재) — 1500개씩 여러 페이지, weight 예산 안에서 받음. 캐시하지 않음(메모리 보호)
  // endTime까지의 캔들 limit개 (백테스트의 그리드 도달 시점 RSI 확인용 — 과거 구간이라 값이 안 바뀌므로 캐시).
  // 실패는 throw: 조용히 넘기면 RSI 청산이 빠진 결과가 정상 결과처럼 섞임
  private static windowCache = new Map<string, Kline[]>();
  async getFuturesKlinesWindow(symbol: string, interval: string, endTime: number, limit: number): Promise<Kline[]> {
    const key = `${symbol}|${interval}|${endTime}|${limit}`;
    const hit = BinanceService.windowCache.get(key);
    if (hit) return hit;
    for (let attempt = 0; ; attempt++) {
      try {
        await acquireFuturesWeight(klinesWeight(limit));
        const { data } = await this.futuresClient.get('/fapi/v1/klines', { params: { symbol, interval, endTime, limit } });
        const rows: Kline[] = data.map((k: any[]) => ({
          openTime: k[0], open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5], closeTime: k[6], takerBuyVolume: +k[9]
        }));
        if (endTime < Date.now()) {
          if (BinanceService.windowCache.size >= 3000) BinanceService.windowCache.delete(BinanceService.windowCache.keys().next().value!);
          BinanceService.windowCache.set(key, rows);
        }
        return rows;
      } catch (e: any) {
        const throttled = e.response?.status === 429 || /일시 제한|IP 차단/.test(e.message ?? '');
        if (!throttled || attempt >= 2) throw e;
      }
    }
  }

  // endTime 지정 시 그 시각까지만 (실거래 표본 입력값 복원처럼 과거 일부 구간만 필요할 때)
  async getFuturesKlinesRange(symbol: string, interval: string, startTime: number, endTime?: number): Promise<Kline[]> {
    const out: Kline[] = [];
    let cursor = startTime;
    for (let page = 0; page < 20; page++) {
      let data: any[] | null = null;
      for (let attempt = 0; attempt <= 2 && data === null; attempt++) {
        try {
          await acquireFuturesWeight(klinesWeight(1500));
          data = (await this.futuresClient.get('/fapi/v1/klines', { params: { symbol, interval, startTime: cursor, limit: 1500, ...(endTime ? { endTime } : {}) } })).data;
        } catch (e: any) {
          const throttled = e.response?.status === 429 || /일시 제한|IP 차단/.test(e.message ?? '');
          if (!throttled || attempt >= 2) throw e;
        }
      }
      const batch: Kline[] = data!.map((k: any[]) => ({
        openTime: k[0], open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5], closeTime: k[6], takerBuyVolume: +k[9]
      }));
      out.push(...batch);
      if (batch.length < 1500) break;
      cursor = batch[batch.length - 1].openTime + 1;
    }
    return out;
  }

  // 1h 단위 미결제약정(USDT 가치) / 전체 계정 롱숏비율 이력. 30일 이전 구간은 바이낸스가 제공하지 않음 → 잘라서 요청.
  // startTime 미지정 = 최근 limit개. 실패(데이터 없는 코인 등)는 null
  async getOpenInterestHist(symbol: string, startTime?: number, endTime?: number): Promise<SeriesRow[] | null> {
    return this.getFuturesDataSeries('/futures/data/openInterestHist', symbol, r => +r.sumOpenInterestValue, startTime, endTime);
  }
  async getLongShortRatioHist(symbol: string, startTime?: number, endTime?: number): Promise<SeriesRow[] | null> {
    return this.getFuturesDataSeries('/futures/data/globalLongShortAccountRatio', symbol, r => +r.longShortRatio, startTime, endTime);
  }
  private async getFuturesDataSeries(
    path: string, symbol: string, pick: (r: any) => number, startTime?: number, endTime?: number
  ): Promise<SeriesRow[] | null> {
    const H = 3_600_000;
    const now = Date.now();
    try {
      if (startTime === undefined) {
        await acquireDataSlot();
        const { data } = await this.futuresClient.get(path, { params: { symbol, period: '1h', limit: 30 } });
        return (data as any[]).map(r => ({ t: +r.timestamp, v: pick(r) })).sort((a, b) => a.t - b.t);
      }
      const end = Math.min(endTime ?? now, now);
      let cursor = Math.max(startTime, now - FUTURES_DATA_RETENTION_MS);
      const out: SeriesRow[] = [];
      for (let page = 0; page < 4 && cursor < end; page++) {
        const pageEnd = Math.min(end, cursor + 499 * H);
        await acquireDataSlot();
        const { data } = await this.futuresClient.get(path, { params: { symbol, period: '1h', limit: 500, startTime: cursor, endTime: pageEnd } });
        const rows = (data as any[]).map(r => ({ t: +r.timestamp, v: pick(r) }));
        out.push(...rows);
        cursor = pageEnd + 1;
      }
      out.sort((a, b) => a.t - b.t);
      return out;
    } catch (e: any) {
      console.warn(`[futures/data] ${symbol} ${path} 실패: ${e.message}`);
      return null;
    }
  }

  private async getFundingRateHistoryInner(symbol: string, startTime: number): Promise<FundingRateRow[] | null> {
    const cached = BinanceService.fundingCache.get(symbol);
    if (cached && cached.from <= startTime && Date.now() - cached.ts < BinanceService.FUNDING_CACHE_TTL) {
      return cached.rows;
    }
    const inflight = BinanceService.fundingInflight.get(symbol);
    if (inflight) {
      const rows = await inflight;
      // 진행 중이던 요청이 더 짧은 구간이었으면 아래에서 다시 받음
      const c = BinanceService.fundingCache.get(symbol);
      if (rows && c && c.from <= startTime) return rows;
    }

    const promise = (async (): Promise<FundingRateRow[] | null> => {
      const rows: FundingRateRow[] = [];
      let cursor = startTime;
      for (let page = 0; page < BinanceService.FUNDING_MAX_PAGES; page++) {
        const now = Date.now();
        BinanceService.fundingCallTimes = BinanceService.fundingCallTimes.filter(t => now - t < 300_000);
        if (BinanceService.fundingCallTimes.length >= BinanceService.FUNDING_CALLS_PER_5M) return null;
        BinanceService.fundingCallTimes.push(now);
        await acquireFuturesWeight(1);

        const res = await this.futuresClient.get('/fapi/v1/fundingRate', { params: { symbol, startTime: cursor, limit: 1000 } });
        const batch: FundingRateRow[] = (res.data as any[]).map(r => ({
          fundingTime: Number(r.fundingTime),
          fundingRate: parseFloat(r.fundingRate),
          markPrice:   r.markPrice ? parseFloat(r.markPrice) || null : null,
        }));
        rows.push(...batch);
        if (batch.length < 1000) {
          BinanceService.fundingCache.set(symbol, { from: startTime, rows, ts: Date.now() });
          return rows;
        }
        cursor = batch[batch.length - 1].fundingTime + 1;
      }
      // 페이지 상한 도달 — 받은 구간만으로는 시작 부분이 비어있지 않으니 그대로 쓰되 최신 구간이 잘림 → 미반영 처리
      return null;
    })().catch(() => null);

    BinanceService.fundingInflight.set(symbol, promise);
    try {
      return await promise;
    } finally {
      BinanceService.fundingInflight.delete(symbol);
    }
  }

  static getFuturesBannedUntil(): number { return BinanceService.futuresBannedUntil; }

  // 전략 검증 등 대량 조회용 — weight 예산(acquireFuturesWeight) 안에서만 요청하고, 일시 제한(429)에
  // 걸리면 해제 후 재시도. 캐시/동시요청 공유는 getFuturesKlines 그대로 사용
  async getFuturesKlinesPaced(symbol: string, interval: string, limit: number, retries = 2): Promise<Kline[]> {
    for (let attempt = 0; ; attempt++) {
      try {
        if (!this.hasFreshKlines(symbol, interval, limit)) await acquireFuturesWeight(klinesWeight(limit));
        return await this.getFuturesKlines(symbol, interval, limit);
      } catch (e: any) {
        const throttled = e.response?.status === 429 || /일시 제한|IP 차단/.test(e.message ?? '');
        if (!throttled || attempt >= retries) throw e;
        // acquireFuturesWeight가 차단 해제 시각까지 기다려줌
      }
    }
  }

  private hasFreshKlines(symbol: string, interval: string, limit: number): boolean {
    const cached = this.klinesCache.get(`${symbol}|${interval}|${limit}`);
    return !!cached && Date.now() - cached.ts < BinanceService.klinesCacheTtlFor(interval, limit);
  }

  async getFuturesKlines(symbol: string, interval: string, limit = 500): Promise<Kline[]> {
    const cacheKey = `${symbol}|${interval}|${limit}`;
    const cached = this.klinesCache.get(cacheKey);
    if (cached && Date.now() - cached.ts < BinanceService.klinesCacheTtlFor(interval, limit)) return cached.data;

    // 동시에 여러 전략/유저가 같은 심볼을 요청해도 실제 HTTP 호출은 1회만 — 진행 중인 요청을 공유
    const inflight = this.futuresKlinesInflight.get(cacheKey);
    if (inflight) return inflight;

    const promise = (async () => {
      let res;
      try {
        res = await this.futuresClient.get('/fapi/v1/klines', { params: { symbol, interval, limit } });
      } catch (e: any) {
        if (e.response?.status === 429) {
          await new Promise(r => setTimeout(r, 5000));
          res = await this.futuresClient.get('/fapi/v1/klines', { params: { symbol, interval, limit } });
        } else {
          throw e;
        }
      }
      const data: Kline[] = res.data.map((k: any[]) => ({
        openTime: k[0], open: +k[1], high: +k[2], low: +k[3],
        close: +k[4], volume: +k[5], closeTime: k[6], takerBuyVolume: +k[9]
      }));
      // 1h 캐시는 같은 사이클에 받은 심볼들이 정확히 같은 시각에 만료돼 5분마다 수백 개가 한꺼번에 재조회됨
      // → 만료 시점을 180~300초로 흩뿌려 피크 요청량을 낮춤 (ts를 과거로 밀면 그만큼 일찍 만료)
      const jitterMs = interval === '1h' ? Math.random() * 120_000 : 0;
      this.klinesCache.set(cacheKey, { data, ts: Date.now() - jitterMs });
      return data;
    })();

    this.futuresKlinesInflight.set(cacheKey, promise);
    try {
      return await promise;
    } finally {
      this.futuresKlinesInflight.delete(cacheKey);
    }
  }

  // 선물 전용 상장 코인은 스팟에 존재하지 않아 getKlinesSince(스팟)로는 캔들을 못 가져옴 — 포지션 모니터링(그리드/SL/TP 소급 감지)은 반드시 선물 캔들 사용
  // startTime(포지션 오픈 시각)이 고정값이라 캐시 키로 안전 — 가상거래 스캔 사이클(60초)마다
  // 유저별로 반복 호출되며 매번 weight 10(limit>1000)짜리 요청을 새로 보내던 걸 캐시로 흡수
  async getFuturesKlinesSince(symbol: string, interval: string, startTime: number): Promise<Kline[]> {
    const cacheKey = `${symbol}|${interval}|since:${startTime}`;
    const cached = this.klinesCache.get(cacheKey);
    if (cached && Date.now() - cached.ts < BinanceService.KLINES_CACHE_TTL) return cached.data;

    // 필요한 캔들 수만 요청 (경과 시간 기반, 최대 1500) — 매번 최대치로 요청하던 weight 낭비 제거
    const minsPerCandle: Record<string, number> = {
      '1m': 1, '5m': 5, '15m': 15, '30m': 30, '1h': 60, '4h': 240, '1d': 1440
    };
    const elapsedMs = Math.max(0, Date.now() - startTime);
    const neededCandles = Math.ceil(elapsedMs / ((minsPerCandle[interval] ?? 60) * 60_000)) + 2;
    const limit = Math.min(1500, Math.max(2, neededCandles));

    const { data } = await this.futuresClient.get('/fapi/v1/klines', {
      params: { symbol, interval, startTime, limit }
    });
    const result: Kline[] = data.map((k: any[]) => ({
      openTime: k[0], open: +k[1], high: +k[2], low: +k[3],
      close: +k[4], volume: +k[5], closeTime: k[6], takerBuyVolume: +k[9]
    }));
    this.klinesCache.set(cacheKey, { data: result, ts: Date.now() });
    return result;
  }

  async get24hrTickers(): Promise<any[]> {
    const { data } = await this.spotClient.get('/api/v3/ticker/24hr');
    return data;
  }

  async getFutures24hrTickers(): Promise<any[]> {
    if (this.futuresTickersCache && Date.now() - this.futuresTickersCache.ts < BinanceService.TICKERS_CACHE_TTL) {
      return this.futuresTickersCache.data;
    }
    // 같은 사이클 내 여러 전략/유저의 동시 요청을 1회 호출로 합침
    if (this.futuresTickersInflight) return this.futuresTickersInflight;

    this.futuresTickersInflight = (async () => {
      const { data } = await this.futuresClient.get('/fapi/v1/ticker/24hr');
      this.futuresTickersCache = { data, ts: Date.now() };
      return data;
    })();

    try {
      return await this.futuresTickersInflight;
    } finally {
      this.futuresTickersInflight = null;
    }
  }

  // 심볼 정밀도/상장일 등 메타데이터라 자주 안 바뀜 — 매 사이클(15초)마다 재조회하던 걸 1시간 캐시로 흡수
  private static futuresExchangeInfoCache: { data: any; ts: number } | null = null;
  private static readonly EXCHANGE_INFO_CACHE_TTL = 3_600_000;

  async getFuturesExchangeInfo(): Promise<any> {
    if (BinanceService.futuresExchangeInfoCache && Date.now() - BinanceService.futuresExchangeInfoCache.ts < BinanceService.EXCHANGE_INFO_CACHE_TTL) {
      return BinanceService.futuresExchangeInfoCache.data;
    }
    const { data } = await this.futuresClient.get('/fapi/v1/exchangeInfo');
    BinanceService.futuresExchangeInfoCache = { data, ts: Date.now() };
    return data;
  }

  async getFuturesSymbols(): Promise<Set<string>> {
    if (this.futuresSymbolsCache && Date.now() - this.futuresSymbolsCachedAt < 3_600_000) {
      return this.futuresSymbolsCache;
    }
    const info = await this.getFuturesExchangeInfo();
    this.futuresSymbolsCache = new Set(
      (info.symbols as any[])
        .filter((s: any) => s.status === 'TRADING' && s.contractType === 'PERPETUAL')
        .map((s: any) => s.symbol)
    );
    this.futuresSymbolsCachedAt = Date.now();
    return this.futuresSymbolsCache;
  }

  // 심볼 → 선물 상장일(onboardDate, ms) — 상장 N일 미만 코인 제외 필터용
  async getFuturesOnboardDates(): Promise<Map<string, number>> {
    if (this.futuresOnboardDatesCache && Date.now() - this.futuresOnboardDatesCachedAt < 3_600_000) {
      return this.futuresOnboardDatesCache;
    }
    const info = await this.getFuturesExchangeInfo();
    this.futuresOnboardDatesCache = new Map(
      (info.symbols as any[]).map((s: any) => [s.symbol, s.onboardDate as number])
    );
    this.futuresOnboardDatesCachedAt = Date.now();
    return this.futuresOnboardDatesCache;
  }

  async getFuturesPremiumIndex(): Promise<any[]> {
    // 마크 가격 웹소켓 스트림이 살아있으면 REST 폴링 없이 그 캐시를 REST와 동일한 모양으로 반환.
    // 스트림이 끊기면 아래 기존 REST(+캐시) 경로로 자동 폴백.
    if (isMarkPriceStreamHealthy()) {
      return Array.from(getAllMarkPrices(), ([symbol, markPrice]) => ({ symbol, markPrice: markPrice.toString() }));
    }

    if (this.futuresPremiumIndexCache && Date.now() - this.futuresPremiumIndexCache.ts < BinanceService.PREMIUM_INDEX_CACHE_TTL) {
      return this.futuresPremiumIndexCache.data;
    }
    if (this.futuresPremiumIndexInflight) return this.futuresPremiumIndexInflight;

    this.futuresPremiumIndexInflight = (async () => {
      const { data } = await this.futuresClient.get('/fapi/v1/premiumIndex');
      this.futuresPremiumIndexCache = { data, ts: Date.now() };
      return data;
    })();

    try {
      return await this.futuresPremiumIndexInflight;
    } finally {
      this.futuresPremiumIndexInflight = null;
    }
  }

  // ── 인증 필요 API ────────────────────────────────────────────
  // 실거래 sync 루프(15초)에서 syncClosed/fillLiveGrids/closeOnRsiReversal 등 여러 함수가
  // 같은 사이클 내에서 각자 조회하면서 IP weight를 불필요하게 반복 소모 — 짧은 TTL로 흡수
  private static readonly ACCOUNT_CACHE_TTL = 5_000;
  private accountInfoCache: { data: any; ts: number } | null = null;
  private positionsCache: { data: any[]; ts: number } | null = null;

  async getAccountInfo(): Promise<any> {
    if (this.accountInfoCache && Date.now() - this.accountInfoCache.ts < BinanceService.ACCOUNT_CACHE_TTL) {
      return this.accountInfoCache.data;
    }
    const { data } = await this.futuresClient.get('/fapi/v2/account', {
      params: this.signedParams()
    });
    this.accountInfoCache = { data, ts: Date.now() };
    return data;
  }

  async getPositions(): Promise<any[]> {
    if (this.positionsCache && Date.now() - this.positionsCache.ts < BinanceService.ACCOUNT_CACHE_TTL) {
      return this.positionsCache.data;
    }
    const { data } = await this.futuresClient.get('/fapi/v2/positionRisk', {
      params: this.signedParams()
    });
    const filtered = (data as any[]).filter(p => parseFloat(p.positionAmt) !== 0);
    this.positionsCache = { data: filtered, ts: Date.now() };
    return filtered;
  }

  async getOpenOrders(symbol?: string): Promise<any[]> {
    const params = symbol ? this.signedParams({ symbol }) : this.signedParams();
    const { data } = await this.futuresClient.get('/fapi/v1/openOrders', { params });
    return data;
  }

  async setLeverage(symbol: string, leverage: number): Promise<any> {
    const { data } = await this.futuresClient.post('/fapi/v1/leverage', null, {
      params: this.signedParams({ symbol, leverage })
    });
    return data;
  }

  async setMarginType(symbol: string, marginType: 'ISOLATED' | 'CROSSED'): Promise<any> {
    try {
      const { data } = await this.futuresClient.post('/fapi/v1/marginType', null, {
        params: this.signedParams({ symbol, marginType })
      });
      return data;
    } catch {
      // 이미 설정된 경우 에러 무시
    }
  }

  async placeOrder(params: {
    symbol: string;
    side: 'BUY' | 'SELL';
    type: 'LIMIT' | 'MARKET' | 'STOP_MARKET' | 'TAKE_PROFIT_MARKET';
    quantity?: string;
    price?: string;
    stopPrice?: string;
    reduceOnly?: boolean;
    closePosition?: boolean;
    positionSide?: 'BOTH' | 'LONG' | 'SHORT';
  }): Promise<any> {
    const body: Record<string, string | number> = {
      symbol: params.symbol,
      side: params.side,
      type: params.type,
    };
    if (params.quantity) body.quantity = params.quantity;
    if (params.price) { body.price = params.price; body.timeInForce = 'GTC'; }
    if (params.stopPrice) body.stopPrice = params.stopPrice;
    if (params.reduceOnly) body.reduceOnly = 'true';
    if (params.closePosition) body.closePosition = 'true';
    if (params.positionSide) body.positionSide = params.positionSide;

    const { data } = await this.futuresClient.post('/fapi/v1/order', null, {
      params: this.signedParams(body)
    });
    return data;
  }

  // 2025-12-09부로 STOP_MARKET/TAKE_PROFIT_MARKET 등 조건부 주문은 /fapi/v1/order에서 막히고
  // 전용 Algo Order API(/fapi/v1/algoOrder)로 이전됨 (-4120 STOP_ORDER_SWITCH_ALGO)
  async placeAlgoOrder(params: {
    symbol: string;
    side: 'BUY' | 'SELL';
    type: 'STOP_MARKET' | 'TAKE_PROFIT_MARKET';
    triggerPrice: string;
    quantity?: string;
    reduceOnly?: boolean;
    closePosition?: boolean;
    positionSide?: 'BOTH' | 'LONG' | 'SHORT';
  }): Promise<any> {
    const body: Record<string, string> = {
      algoType: 'CONDITIONAL',
      symbol: params.symbol,
      side: params.side,
      type: params.type,
      triggerPrice: params.triggerPrice,
    };
    if (params.quantity) body.quantity = params.quantity;
    if (params.reduceOnly) body.reduceOnly = 'true';
    if (params.closePosition) body.closePosition = 'true';
    if (params.positionSide) body.positionSide = params.positionSide;

    const { data } = await this.futuresClient.post('/fapi/v1/algoOrder', null, {
      params: this.signedParams(body)
    });
    return data; // { algoId, ... }
  }

  async getAlgoOrder(algoId: number): Promise<any> {
    const { data } = await this.futuresClient.get('/fapi/v1/algoOrder', {
      params: this.signedParams({ algoId })
    });
    return data;
  }

  async cancelAlgoOrder(algoId: number): Promise<any> {
    const { data } = await this.futuresClient.delete('/fapi/v1/algoOrder', {
      params: this.signedParams({ algoId })
    });
    return data;
  }

  async cancelAllAlgoOrders(symbol: string): Promise<any> {
    const { data } = await this.futuresClient.delete('/fapi/v1/algoOpenOrders', {
      params: this.signedParams({ symbol })
    });
    return data;
  }

  async cancelOrder(symbol: string, orderId: number): Promise<any> {
    const { data } = await this.futuresClient.delete('/fapi/v1/order', {
      params: this.signedParams({ symbol, orderId })
    });
    return data;
  }

  async cancelAllOrders(symbol: string): Promise<any> {
    const { data } = await this.futuresClient.delete('/fapi/v1/allOpenOrders', {
      params: this.signedParams({ symbol })
    });
    return data;
  }

  async getDualSidePosition(): Promise<boolean> {
    const { data } = await this.futuresClient.get('/fapi/v1/positionSide/dual', {
      params: this.signedParams()
    });
    return data.dualSidePosition; // true = 헤지 모드, false = 단방향 모드
  }

  async getOrder(symbol: string, orderId: number): Promise<any> {
    const { data } = await this.futuresClient.get('/fapi/v1/order', {
      params: this.signedParams({ symbol, orderId })
    });
    return data;
  }

  async getUserTrades(symbol: string, startTime?: number, limit = 50): Promise<any[]> {
    const params: Record<string, any> = { symbol, limit };
    if (startTime) params.startTime = startTime;
    const { data } = await this.futuresClient.get('/fapi/v1/userTrades', {
      params: this.signedParams(params)
    });
    return data;
  }

  // 펀딩피(FUNDING_FEE)·수수료(COMMISSION) 등 손익 내역 — 심볼을 지정하지 않고 구간 전체를 받음
  // (심볼별 호출은 로그 건수 × 타입 × 구간만큼 요청이 쌓여 IP 한도를 잡아먹음). 구간은 7일 이하로 호출측에서 나눔.
  // 1000건이 넘으면 마지막 시각 이후부터 이어서 받음 — 반환 행에는 symbol이 포함되어 호출측에서 필터링
  async getIncomeAll(incomeType: string, startTime: number, endTime: number): Promise<any[]> {
    const all: any[] = [];
    let from = startTime;
    while (true) {
      const { data } = await this.futuresClient.get('/fapi/v1/income', {
        params: this.signedParams({ incomeType, startTime: from, endTime, limit: 1000 })
      });
      all.push(...data);
      if (data.length < 1000) break;
      const next = Math.max(...data.map((r: any) => Number(r.time))) + 1;
      if (next <= from) break;   // 같은 시각 행이 1000건 넘게 몰린 극단적 경우 무한 루프 방지
      from = next;
    }
    return all;
  }

  // 전체 심볼 유지증거금률(MMR) 구간표를 한 번에 캐시 — 심볼 지정 호출도 weight 1이지만
  // 심볼 없이 호출하면 전체 심볼을 단 1번(weight 1)으로 받아올 수 있어 이 방식 사용
  // (승률검증처럼 후보 코인 수백 개를 백테스트할 때도 조회는 총 1번). 계좌별로 다르지 않고
  // (표준 티어 기준) 자주 안 바뀌므로 24시간 캐시.
  private static allBracketsCache: { data: Map<string, LeverageBracket[]>; ts: number } | null = null;
  private static readonly LEVERAGE_BRACKET_CACHE_TTL = 24 * 3_600_000;
  private static allBracketsInflight: Promise<Map<string, LeverageBracket[]>> | null = null;

  private async fetchAllLeverageBrackets(): Promise<Map<string, LeverageBracket[]>> {
    if (BinanceService.allBracketsCache && Date.now() - BinanceService.allBracketsCache.ts < BinanceService.LEVERAGE_BRACKET_CACHE_TTL) {
      return BinanceService.allBracketsCache.data;
    }
    // 캐시 만료 직후 여러 백테스트 워커가 동시에 걸리는 상황(40개 동시 실행) 대비 — 진행 중인 요청 공유
    if (BinanceService.allBracketsInflight) return BinanceService.allBracketsInflight;

    BinanceService.allBracketsInflight = (async () => {
      const { data } = await this.futuresClient.get('/fapi/v1/leverageBracket', {
        params: this.signedParams()
      });
      const map = new Map<string, LeverageBracket[]>(
        (data as any[]).map(entry => [
          entry.symbol,
          ((entry.brackets ?? []) as any[]).map(b => ({
            bracket: b.bracket, initialLeverage: b.initialLeverage,
            notionalCap: b.notionalCap, notionalFloor: b.notionalFloor,
            maintMarginRatio: b.maintMarginRatio, cum: b.cum
          }))
        ])
      );
      BinanceService.allBracketsCache = { data: map, ts: Date.now() };
      return map;
    })();

    try {
      return await BinanceService.allBracketsInflight;
    } finally {
      BinanceService.allBracketsInflight = null;
    }
  }

  async getLeverageBracket(symbol: string): Promise<LeverageBracket[]> {
    const all = await this.fetchAllLeverageBrackets();
    return all.get(symbol) ?? [];
  }
}

// 백테스트/가상거래는 실제 계좌 포지션이 없어 Binance가 실시간 청산가를 안 줌 —
// 거래 권한 없는 조회 전용 공용 키(BINANCE_API_KEY/SECRET, .env)로 유지증거금률 구간표를 조회해
// 청산가를 추정하는 용도로만 사용. 키가 없으면 getLeverageBracket 호출 시 인증 에러로 실패하고,
// 호출부는 이를 잡아 기존 방식(레버리지 기반 단순 추정)으로 폴백함
export const binanceMaster = new BinanceService(process.env.BINANCE_API_KEY, process.env.BINANCE_API_SECRET);

// notional(포지션 규모)에 맞는 유지증거금률 구간 선택 — 백테스트처럼 브라켓을 심볼당 한 번만
// 조회해두고 캔들 루프 안에서는 네트워크 호출 없이 반복 재사용할 때 씀
export function pickLeverageBracket(brackets: LeverageBracket[], notionalUsdt: number): { mmr: number; cum: number } {
  if (brackets.length === 0) return { mmr: 0, cum: 0 };
  const b = brackets.find(x => notionalUsdt > x.notionalFloor && notionalUsdt <= x.notionalCap) ?? brackets[brackets.length - 1];
  return { mmr: b.maintMarginRatio, cum: b.cum };
}

// 심볼의 실제(마스터 키 있을 때) 또는 추정 청산가 — 실거래처럼 Binance가 직접 주는 liquidationPrice가
// 없는 상황(가상거래/신규 진입 전 미리보기)에서 사용
export async function estimateLiquidationPrice(
  symbol: string,
  marginUsdt: number,
  qty: number,
  avgEntryPrice: number,
  side: 'LONG' | 'SHORT' = 'SHORT'
): Promise<number | null> {
  try {
    const brackets = await binanceMaster.getLeverageBracket(symbol);
    if (brackets.length === 0) return null;
    const { mmr, cum } = pickLeverageBracket(brackets, qty * avgEntryPrice);
    return calcIsolatedLiquidationPrice(marginUsdt, qty, avgEntryPrice, mmr, cum, side);
  } catch {
    return null;
  }
}

export const binance = new BinanceService();
