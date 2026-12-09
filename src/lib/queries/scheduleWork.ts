import { supabase } from '@/lib/supabase'

export interface WorkForecast {
  id: string
  code: string
  name: string
  start: string
  finish: string
  baseline_start: string
  baseline_finish: string
  progress: number
  tracked: boolean
  team: string | null
  reason: string | null
  local_delay: number
  remaining_qty: number
  unit: string
  float_days: number
}
export interface WorkReport {
  activities: Record<string, WorkForecast>
  history: { at: string; note: string; by: string | null; finish: string }[]
  approved: { at: string; note: string; dates: Record<string, WorkForecast> } | null
}
export async function fetchWorkReport(project: string): Promise<WorkReport> {
  const { data, error } = await supabase.rpc('schedule_work_report', { p_project: project })
  if (error) throw error
  return data as WorkReport
}
export async function moveDailyTask(project: string, task: string, date: string, reason: string) {
  const { error } = await supabase.rpc('move_schedule_task', {
    p_project: project, p_task: task, p_date: date, p_reason: reason,
  })
  if (error) throw error
}
export async function publishDailyWork(project: string) {
  const { data, error } = await supabase.rpc('publish_schedule_work', { p_project: project })
  if (error) throw error
  return Number(data)
}
export async function approveForecast(project: string, report: WorkReport, note: string) {
  const { error } = await supabase.rpc('approve_schedule_forecast', {
    p_project: project, p_expected: report.activities, p_note: note,
  })
  if (error) throw error
}
export async function assignWorkTrade(project: string, activity: string, trade: string) {
  const { error } = await supabase.rpc('assign_schedule_trade', { p_project: project, p_activity: activity, p_trade: trade })
  if (error) throw error
}

export async function linkDailyInstruction(project: string, task: string, slotTask: string) {
  const { error } = await supabase.rpc('link_daily_instruction', {
    p_project: project, p_task: task, p_slot_task: slotTask,
  })
  if (error) throw error
}
