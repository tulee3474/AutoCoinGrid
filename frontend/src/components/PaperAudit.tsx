import { useState, useEffect, useCallback } from 'react';
import { getPaperAudit, startPaperAudit, applyPaperAudit, PaperAuditState } from '../utils/api';
import { fmtDateTime } from '../utils/datetime';

// 가상거래 허위 익절 점검 — 점검은 읽기만 하고, 목록을 확인한 뒤 '보정 적용'을 눌러야 기록과 잔고가 바뀜
const usd = (v: number) => `${v >= 0 ? '+' : '-'}$${Math.abs(v).toFixed(2)}`;
const EXIT: Record<string, string> = { takeProfit: '익절', stopLoss: '손절', timeout: '시간 만료', rsiOverheat: 'RSI 청산' };
const errText = (e: any) => e.response?.data?.error ?? e.message;

export default function PaperAudit() {
  const [st, setSt] = useState<PaperAuditState | null>(null);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => getPaperAudit().then(setSt).catch(e => setMsg(errText(e))), []);

  useEffect(() => { load(); }, [load]);
  const running = !!st?.running;
  useEffect(() => {
    if (!running) return;
    const id = setInterval(load, 3000);
    return () => clearInterval(id);
  }, [running, load]);

  const start = async () => {
    setMsg('');
    try { await startPaperAudit(); await load(); } catch (e: any) { setMsg(errText(e)); }
  };

  const r = st?.report;
  const fixable = r?.items.filter(i => i.fix) ?? [];
  const delta = fixable.reduce((a, i) => a + i.fix!.netUsdt - i.netUsdt, 0);
  const users = new Map<string, { n: number; delta: number }>();
  for (const i of fixable) {
    const u = users.get(i.email) ?? { n: 0, delta: 0 };
    users.set(i.email, { n: u.n + 1, delta: u.delta + i.fix!.netUsdt - i.netUsdt });
  }

  const apply = async () => {
    if (!r) return;
    if (!confirm(`허위 익절 ${fixable.length}건을 실제 시세로 다시 계산한 결과로 바꾸고, 가상 지갑 ${users.size}개의 잔고를 합계 ${usd(delta)} 조정합니다. 원래 값은 기록에 남습니다. 적용할까요?`)) return;
    setBusy(true);
    try {
      const x = await applyPaperAudit(r.at);
      setMsg(`${x.fixed}건 보정 완료 (건너뜀 ${x.skipped}건), 잔고 합계 변화 ${usd(x.deltaUsdt)}`);
      await load();
    } catch (e: any) {
      setMsg(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="bg-card border border-border rounded-xl p-4 space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-gray-300">가상거래 허위 익절 점검</h2>
          <p className="text-xs text-gray-500 mt-0.5">
            그리드 체결 후 실제로는 닿지 않은 가격에 익절로 기록된 거래를 찾습니다. 점검만으로는 기록이 바뀌지 않습니다.
          </p>
        </div>
        <button onClick={start} disabled={running || busy}
          className="text-xs text-accent border border-accent/30 rounded px-3 py-1.5 disabled:opacity-40">
          {running ? `점검 중 ${st!.running!.done}/${st!.running!.total || '…'} 코인` : r ? '다시 점검' : '점검 시작'}
        </button>
      </div>
      {st?.error && <p className="text-xs text-down">점검 실패: {st.error}</p>}
      {msg && <p className="text-xs text-gray-300">{msg}</p>}

      {r && !running && (
        <>
          <p className="text-xs text-gray-400">
            그리드 후 익절 {r.checked}건 중 정상 {r.legit}건 · 허위 {r.items.length}건 · 확인 불가 {r.skipped}건.
            보정 가능 {fixable.length}건 (순손익 합계 {usd(delta)} 변화), 나머지 {r.items.length - fixable.length}건은 그대로 둡니다.
          </p>
          {fixable.length > 0 && (
            <button onClick={apply} disabled={busy}
              className="text-xs text-warn border border-warn/30 rounded px-3 py-1.5 disabled:opacity-40">
              {busy ? '적용 중...' : `${fixable.length}건 보정 적용`}
            </button>
          )}
          <details className="text-xs text-gray-400">
            <summary className="cursor-pointer">계정별 변화 ({users.size}개)</summary>
            <div className="mt-1 grid sm:grid-cols-2 gap-x-6 num">
              {[...users].sort((a, b) => a[1].delta - b[1].delta).map(([email, u]) => (
                <div key={email} className="flex justify-between">
                  <span>{email} ({u.n}건)</span><span className="text-gray-300">{usd(u.delta)}</span>
                </div>
              ))}
            </div>
          </details>
          <details className="text-xs text-gray-400">
            <summary className="cursor-pointer">거래 목록 ({r.items.length}건)</summary>
            <div className="mt-1 max-h-96 overflow-auto">
              <table className="w-full whitespace-nowrap">
                <thead>
                  <tr className="text-left text-gray-500">
                    <th className="pr-3 font-medium">진입</th><th className="pr-3 font-medium">계정 · 전략</th>
                    <th className="pr-3 font-medium">코인</th><th className="pr-3 font-medium">기록</th><th className="font-medium">다시 계산</th>
                  </tr>
                </thead>
                <tbody>
                  {r.items.map(i => (
                    <tr key={i.id} className="border-t border-border/40">
                      <td className="py-1 pr-3">{fmtDateTime(i.entryTime)}</td>
                      <td className="pr-3">{i.email} · {i.strategyName}</td>
                      <td className="pr-3 text-gray-200">{i.symbol.replace('USDT', '')}</td>
                      <td className="pr-3 num">익절 @ {i.exitPrice.toPrecision(4)} {usd(i.netUsdt)}</td>
                      <td className="num">
                        {i.fix
                          ? `${EXIT[i.fix.exitReason] ?? i.fix.exitReason} @ ${i.fix.exitPrice.toPrecision(4)} ${usd(i.fix.netUsdt)}`
                          : <span className="text-gray-600">보정 안 함 — {i.note}</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </>
      )}
    </div>
  );
}
