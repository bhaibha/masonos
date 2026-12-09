import { useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { errText } from '@/lib/errText'
import { TRADES } from '@/lib/types'
import { approveForecast, assignWorkTrade, publishDailyWork, type WorkReport } from '@/lib/queries/scheduleWork'

function difference(a: string, b: string) {
  return Math.round((Date.parse(a) - Date.parse(b)) / 86_400_000)
}
function latest(dates: string[]) {
  return dates.reduce((last, date) => date > last ? date : last, '')
}

export function ScheduleForecast({ report, project, manager, reload, today }: {
  today: string; report: WorkReport; project: string; manager: boolean; reload: () => Promise<void>
}) {
  const [all, setAll] = useState(false)
  const [note, setNote] = useState('')
  const [working, setWorking] = useState(false)
  const rows = Object.values(report.activities).sort((a,b) => a.start.localeCompare(b.start) || a.code.localeCompare(b.code))
  const baseline = latest(rows.map(a => a.baseline_finish))
  const forecast = latest(rows.map(a => a.finish))
  const approved = report.approved?.dates ?? {}
  const changed = rows.some(a => approved[a.id]?.finish !== a.finish || approved[a.id]?.start !== a.start)
    || Object.keys(approved).length !== rows.length
  const approvedFinish = latest(Object.values(approved).map(a => a.finish))
  const delayed = rows.filter(a => a.finish > a.baseline_finish)
  async function run(action: () => Promise<string>) {
    setWorking(true)
    try { toast.success(await action()); await reload() }
    catch (e) { toast.error(errText(e)); await reload() }
    finally { setWorking(false) }
  }
  return <section className="paper space-y-3 p-4" aria-label="Daily work forecast">
    <h2 className="font-semibold">Daily work forecast</h2>
    <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
      {Object.entries({'Original finish':baseline,'Approved finish':approvedFinish || 'Awaiting publication',
        'Forecast finish':forecast,'Delayed activities':String(delayed.length)}).map(([k,v]) =>
        <div key={k}><dt className="text-muted-foreground">{k}</dt><dd className="font-medium">{v}</dd></div>)}
    </dl>
    {manager && rows.some(a => !a.tracked) && <Button disabled={working} onClick={() => void run(async () =>
      (await publishDailyWork(project))+' daily tasks published')}>Publish daily tasks</Button>}
    <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={all} onChange={e=>setAll(e.target.checked)}/>Show all activities</label>
    {(all || delayed.length>0) && <div className="overflow-x-auto"><table className="w-full text-left text-sm">
      <thead><tr>{['Activity','Original finish','Forecast finish','Float','Progress','Responsible team','Delay / recovery','Recovery rate'].map(h=><th className="p-2" key={h}>{h}</th>)}</tr></thead>
      <tbody>{(all ? rows : delayed).map(a=><tr key={a.id} className="border-t align-top">
        <td className="p-2">{a.code} · {a.name}</td><td className="p-2">{a.baseline_finish}</td><td className="p-2">{a.finish}</td>
        <td className="p-2">{a.float_days===0?'Critical':a.float_days+' days'}</td><td className="p-2">{a.progress}%</td>
        <td className="p-2">{a.team || 'Unassigned'}{manager && a.tracked && a.progress<100 && <select aria-label={'Assign trade for '+a.code} value="" disabled={working}
          onChange={e=>{const trade=e.target.value; if (trade) void run(async()=>{await assignWorkTrade(project,a.id,trade);return 'Trade assigned'})}}>
          <option value="">Assign crew…</option>{TRADES.map(t=><option key={t}>{t}</option>)}</select>}</td>
        <td className="min-w-44 p-2">{a.reason || (a.finish>a.baseline_finish?'Predecessor or programme dates':'—')}
        {a.progress<100 && a.finish>a.baseline_finish && <p className="text-muted-foreground">{a.float_days>0
          ? 'Up to '+a.float_days+' more days fit before the project finish. Review independent work for the available crew.'
          : 'Review extra crew or split outstanding work with the site lead. Check predecessor handovers before overlapping trades.'}</p>}</td>
        <td className="min-w-36 p-2">{a.progress<100 && a.finish>a.baseline_finish && a.remaining_qty>0 && approved[a.id]?.finish &&
           approved[a.id].finish >= (a.start>today?a.start:today) &&
           <span>{Number((a.remaining_qty /
             (1+difference(approved[a.id].finish,a.start>today?a.start:today))).toFixed(2))} {a.unit}/day to meet the approved activity finish.</span>}</td>
      </tr>)}</tbody></table></div>}
    {approvedFinish && forecast>approvedFinish && <p className="text-sm">Recover {difference(forecast,approvedFinish)} calendar day(s) on the critical path to meet the approved finish.</p>}
    {report.history.length>0 && <details><summary>Approval history ({report.history.length})</summary>
      <ul className="space-y-1 p-2 text-sm">{report.history.map((h,i)=><li key={h.at+i}>
        {new Date(h.at).toLocaleDateString('en-IN')} · {h.by || 'Project manager'} · {h.note} · Finish {h.finish}
      </li>)}</ul></details>}
    {manager && report.approved && changed && <div className="flex flex-wrap gap-2"><input aria-label="Forecast approval note" className="rounded border px-2" value={note}
      placeholder="Reason for revision" onChange={e=>setNote(e.target.value)}/><Button disabled={working||!note.trim()}
        onClick={()=>void run(async()=>{await approveForecast(project,report,note);setNote('');return 'Revised forecast approved'})}>Approve revised dates</Button></div>}
  </section>
}
