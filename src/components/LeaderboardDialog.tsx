import { useEffect, useRef, useState, type ReactNode } from 'react';
import { leaderboardKey, type LeaderboardEntry, type RankingMetric, type FinishReason } from '../application/leaderboard';
import type { BrowserPlayerSession } from '../application/playerSession';
import type { SparseMonth } from '../application/replaySavePrototype';
import { fetchLeaderboard, submitRankedRun } from '../ui/leaderboardClient';

function Modal({title, onClose, children, busy=false}: {
  title:string; onClose:()=>void; children:ReactNode; busy?:boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    d?.showModal();
    return () => { if (d?.open) d.close(); };
  }, []);
  return <dialog ref={ref} className="save-code-dialog"
    aria-labelledby="leaderboard-dialog-title" onCancel={e=>{e.preventDefault(); if (!busy) onClose();}}>
    <h2 id="leaderboard-dialog-title">{title}</h2>{children}
  </dialog>;
}

const columns: ReadonlyArray<[RankingMetric,string]> = [
  ['months','Months'], ['totalAssets','Total assets'], ['totalProfit','Total profit'],
  ['averageMonthlyProfit','Avg. monthly profit'], ['totalCapitalHeadroom','Total capital headroom'],
  ['leverageHeadroom','Leverage headroom'], ['lcr','LCR'], ['nsfr','NSFR'],
];
const endLabels = {retired:'Ended by player', bank_failure:'Bank failed'};
const pound = new Intl.NumberFormat('en-GB',{style:'currency',currency:'GBP',maximumFractionDigits:0});
function metricText(metric: RankingMetric, value: number | null) {
  if (value == null) return '—';
  if (metric === 'months') return String(value);
  if (metric === 'lcr' || metric === 'nsfr') return (100 * value).toFixed(2) + '%';
  return pound.format(value);
}
export function LeaderboardPage() {
  const [sort,setSort] = useState<{metric:RankingMetric; dir:'asc'|'desc'}>({metric:'totalAssets',dir:'desc'});
  const [end,setEnd] = useState<FinishReason | ''>('');
  const [rows,setRows] = useState<LeaderboardEntry[] | null>(null);
  const [error,setError] = useState(false);
  useEffect(() => {
    let current = true;
    setRows(null); setError(false);
    void fetchLeaderboard(sort.metric,sort.dir,end).then(r=>{if(current)setRows(r);},()=>{if(current)setError(true);});
    return () => {current=false;};
  },[sort,end]);
  return <main className="leaderboard-page" aria-labelledby="leaderboard-title">
    <h1 id="leaderboard-title">Leaderboard</h1>
    <div className="leaderboard-scroll" tabIndex={0} aria-label="Ranked runs">
      <table className="leaderboard-table"><thead><tr><th scope="col">Rank</th><th scope="col">Player</th>
        {columns.map(([metric,label])=><th key={metric} scope="col" aria-sort={sort.metric===metric ? (sort.dir==='desc'?'descending':'ascending') : undefined}>
          <button type="button" className="leaderboard-sort" onClick={()=>setSort({metric,dir:sort.metric===metric&&sort.dir==='desc'?'asc':'desc'})}>
            {label} <span aria-hidden="true">{sort.metric===metric ? (sort.dir==='desc'?'↓':'↑') : '↕'}</span>
          </button>
        </th>)}
        <th scope="col">End <select aria-label="Filter by end reason" value={end} onChange={e=>setEnd(e.target.value as FinishReason | '')}>
          <option value="">All</option><option value="retired">Ended by player</option><option value="bank_failure">Bank failed</option>
        </select></th>
      </tr></thead><tbody>
        {error || !rows?.length ? <tr><td className="leaderboard-status" colSpan={columns.length+3}>
          <span role={error?'alert':'status'}>{error?'Couldn’t load the leaderboard.':rows===null?'Loading…':end?'No matching runs.':'No finished runs yet.'}</span>
        </td></tr> : rows.map((entry,i)=><tr key={i}>
          <td>{i+1}</td><th scope="row">{entry.username}</th>
          {columns.map(([metric])=><td key={metric}>{metricText(metric,entry[metric])}</td>)}
          <td>{endLabels[entry.cause]}</td>
        </tr>)}
      </tbody></table>
    </div>
  </main>;
}

type Identity = {name:string; key:string};
function remembered():Identity | undefined {
  try {
    const v = JSON.parse(localStorage.getItem('banksim-leaderboard-player') ?? 'null');
    if (v && typeof v.name === 'string' && leaderboardKey.test(v.key)) return v;
  } catch { /* local storage might be off */ }
}
const generateKey = () => Array.from(crypto.getRandomValues(new Uint8Array(24)),v=>v.toString(16).padStart(2,'0')).join('');

export function FinishRunDialog({session, journal, cause, restart, onEnd, onClose}:{
  session:BrowserPlayerSession; journal?:SparseMonth[]; cause:FinishReason;
  restart:boolean; onEnd:()=>void; onClose:()=>void;
}) {
  const [identity] = useState(remembered);
  const [key,setKey] = useState('');
  const pending = useRef<string>();
  const [done,setDone] = useState<Identity>();
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const submit = async () => {
    if (!journal || busy) return;
    const entered = key.trim().toLowerCase();
    const candidate = entered || identity?.key || pending.current || generateKey();
    if (!entered && !identity) pending.current = candidate;
    setBusy(true); setError('');
    try {
      const username = await submitRankedRun(candidate,Boolean(entered || identity),session,cause,journal);
      const accepted = {name:username,key:candidate};
      try { localStorage.setItem('banksim-leaderboard-player',JSON.stringify(accepted)); } catch { /* display key regardless */ }
      setDone(accepted);
    } catch (e) { setError(e instanceof Error ? e.message : 'Couldn’t submit the run.'); }
    finally { setBusy(false); }
  };
  return <Modal title={done?'Run submitted':restart?'End this run?':'Submit failed run'} busy={busy} onClose={done ? onEnd : onClose}>
    {done ? <>
      <p>Keep this private player key to submit again as <strong>{done.name}</strong> on another browser.</p>
      <label>Player key<input readOnly value={done.key} onFocus={e=>e.target.select()}/></label>
      <div className="save-code-actions"><button className="button primary" onClick={onEnd}>{restart?'Start new game':'Done'}</button></div>
    </> : <form onSubmit={e=>{e.preventDefault(); void submit();}}>
      {restart && <p>Starting again replaces the browser autosave. Existing save codes still work.</p>}
      {journal && <>
        <p>Submitting sends your monthly decisions to the verifier for replay. Your alias and results will be public.</p>
        <p>{identity ? <>Posting as <strong>{identity.name}</strong>.</> : 'BankSim assigns you a username when you submit your first run.'}</p>
        <details><summary>Use an existing player key</summary>
          <label>Player key<input type="password" value={key} onChange={e=>setKey(e.target.value)} maxLength={48} autoComplete="off" disabled={busy}/></label>
        </details>
      </>}
      {!journal && <p>This run is not eligible for the leaderboard.</p>}
      {error && <p role="alert">{error}</p>}
      <div className="save-code-actions">
        {journal && <button className="button primary" disabled={busy || Boolean(key && !leaderboardKey.test(key.trim().toLowerCase()))}>
          {busy?'Verifying…':restart?'End and submit':'Submit result'}
        </button>}
        {restart && <button type="button" className="button" disabled={busy} onClick={onEnd}>End without submitting</button>}
        <button type="button" className="button ghost" disabled={busy} onClick={onClose}>Cancel</button>
      </div>
    </form>}
  </Modal>;
}
