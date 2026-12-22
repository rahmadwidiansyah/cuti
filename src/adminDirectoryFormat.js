// Helper format/label khusus AdminDirectory. Dipindah verbatim dari AdminDirectory.vue.
export const categoryLabel = {
  PNS_TU: 'PNS · TU',
  PNS: 'PNS · non-TU',
  PPPK_PPNPN_TU: 'PPPK/PPNPN · TU',
  PPPK_PPNPN: 'PPPK/PPNPN · non-TU',
  KONTRAK: 'Kontrak',
}
const transactionLabels = {
  ALLOCATION: 'Alokasi kuota',
  CARRY_OVER: 'Carry-over',
  ADJUSTMENT: 'Penyesuaian',
  RESERVATION: 'Reservasi',
  RELEASE: 'Pelepasan reservasi',
  CONSUMPTION: 'Pemakaian cuti',
  RESTORATION: 'Pemulihan saldo',
}
const monthShort = ['Jan','Feb','Mar','Apr','Mei','Jun','Jul','Agu','Sep','Okt','Nov','Des']
const nf = new Intl.NumberFormat('id-ID')

export function num(value) {
  if (value === null || value === undefined || value === '') return '—'
  return nf.format(Number(value))
}

export function signed(value) {
  const number = Number(value || 0)
  return number > 0 ? `+${nf.format(number)}` : nf.format(number)
}

export function initials(name) {
  return String(name || '')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map(part => part[0].toUpperCase())
    .join('') || '?'
}

export function formatRange(item) {
  const leave = item.currentLeave
  if (!leave?.startDate) return '-'
  const start = new Date(`${String(leave.startDate).slice(0, 10)}T12:00:00Z`)
  const end = new Date(`${String(leave.endDate).slice(0, 10)}T12:00:00Z`)
  if (Number.isNaN(start.valueOf()) || Number.isNaN(end.valueOf())) return '-'
  const part = (date) => `${date.getUTCDate()} ${monthShort[date.getUTCMonth()]}`
  return `${part(start)}-${part(end)} ${end.getUTCFullYear()}`
}

export function dateText(value) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.valueOf())) return '—'
  return new Intl.DateTimeFormat('id-ID', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date)
}

export function formatDate(value) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.valueOf())) return '—'
  return new Intl.DateTimeFormat('id-ID', { day: 'numeric', month: 'short', year: 'numeric' }).format(date)
}

export function formatDateTime(value) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.valueOf())) return '—'
  return new Intl.DateTimeFormat('id-ID', {
    day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
  }).format(date)
}

export function transactionLabel(type) {
  return transactionLabels[type] || type || '—'
}

export function transactionTone(days) {
  if (Number(days) > 0) return 'success'
  if (Number(days) < 0) return 'danger'
  return 'neutral'
}
