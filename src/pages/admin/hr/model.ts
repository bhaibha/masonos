export const folders = {
  recruitment: 'Recruitment & Offers', employees: 'Employee Files',
  employment: 'Appointment & Employment', payroll: 'Payroll & Salary',
  attendance: 'Attendance & Leave', deployment: 'Site Deployment',
  training: 'Training & Safety', performance: 'Performance & Conduct',
  policies: 'Policies & Acknowledgements', benefits: 'Statutory & Benefits', exit: 'Exit & Clearance',
} as const

export const templates = {
  offer: { name: 'Offer letter', folder: 'recruitment' },
  appointment: { name: 'Appointment letter', folder: 'employment' },
  relieving: { name: 'Relieving letter', folder: 'exit' },
  experience: { name: 'Experience letter', folder: 'exit' },
  salary: { name: 'Salary slip', folder: 'payroll' },
} as const

export type Kind = keyof typeof templates
export type Folder = keyof typeof folders
export type Fields = {
  employee: string; designation: string; employeeId: string; date: string;
  start: string; end: string; month: string; basic: string; allowances: string;
  deductions: string; notes: string; signer: string
}
export const emptyFields = (): Fields => {
  const now = new Date()
  const today = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10)
  return { employee: '', employeeId: '', designation: '', date: today, start: '', end: '',
    month: today.slice(0,7), basic: '', allowances: '0', deductions: '0', notes: '', signer: '' }
}

function paise(amount: string) {
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(amount)) throw new Error('Enter a non-negative amount with up to two decimal places.')
  const [whole, fraction = ''] = amount.split('.')
  return Number(whole) * 100 + Number(fraction.padEnd(2, '0'))
}
export function salaryTotals(f: Fields) {
  const gross = paise(f.basic) + paise(f.allowances)
  const deductions = paise(f.deductions)
  if (deductions > gross) throw new Error('Deductions exceed gross earnings.')
  return { gross, net: gross - deductions }
}
const money = (value: number) => 'INR ' + (value / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

export function documentLines(kind: Kind, f: Fields): string[] {
  if (![f.employee, f.designation, f.date, f.signer].every(v => v.trim())) throw new Error('Enter the employee, designation, document date and signatory.')
  const header = ['Date: ' + f.date, 'Employee: ' + f.employee, ...(f.employeeId ? ['Employee ID: ' + f.employeeId] : []), 'Designation: ' + f.designation, '']
  let body: string[]
  if (kind === 'salary') {
    if (!/^\d{4}-\d{2}$/.test(f.month)) throw new Error('Select the payroll month.')
    const { gross, net } = salaryTotals(f)
    body = ['Pay period: ' + f.month, 'Basic pay: ' + money(paise(f.basic)), 'Allowances: ' + money(paise(f.allowances)),
      'Gross earnings: ' + money(gross), 'Deductions: ' + money(paise(f.deductions)), 'Net pay: ' + money(net)]
  } else {
    if (!f.start) throw new Error('Select the employment start date.')
    if ((kind === 'relieving' || kind === 'experience') && (!f.end || f.end < f.start)) throw new Error('Enter a last working date on or after the start date.')
    const role = f.designation.trim()
    const messages = {
      offer: 'Dear ' + f.employee + ',\n\nWe are pleased to offer you the position of ' + role + ' with Your Masons. Your proposed start date is ' + f.start + '.',
      appointment: 'Dear ' + f.employee + ',\n\nWe confirm your appointment as ' + role + ' with Your Masons, effective ' + f.start + '.',
      relieving: 'Dear ' + f.employee + ',\n\nThis confirms that your employment as ' + role + ' with Your Masons, which began on ' + f.start + ', concluded on ' + f.end + '. You were relieved of your duties on that date.',
      experience: 'To whom it may concern,\n\nThis certifies that ' + f.employee + ' worked with Your Masons as ' + role + ' from ' + f.start + ' to ' + f.end + '.',
    }
    body = [messages[kind]]
  }
  return [...header, ...body, '', f.notes.trim(), '', 'For Your Masons', f.signer.trim()]
}

export const maxFileBytes = 3 * 1024 * 1024
export const supportedMime = ['application/pdf','image/jpeg','image/png']
export async function readAttachment(file: Blob) {
  if (!file.size || file.size > maxFileBytes) throw new Error('Select a non-empty file up to 3 MiB.')
  const bytes = new Uint8Array(await file.arrayBuffer())
  const prefix = Array.from(bytes.slice(0,8), b => b.toString(16).padStart(2,'0')).join('')
  const mime = prefix.startsWith('255044462d') ? 'application/pdf' : prefix.startsWith('ffd8ff') ? 'image/jpeg' : prefix === '89504e470d0a1a0a' ? 'image/png' : ''
  if (!mime) throw new Error('Choose a PDF, JPEG or PNG file.')
  let binary = ''
  for (let i = 0; i < bytes.length; i += 16384) binary += String.fromCharCode(...bytes.subarray(i,i+16384))
  return { mime, file_data: btoa(binary) }
}
