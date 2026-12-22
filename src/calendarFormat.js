// Helper format tanggal/sel kalender. Dipindah verbatim dari CalendarManagement.vue.
export function dateInputValue(date) {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

export function formatLongDate(value) {
  const date = new Date(`${String(value).slice(0, 10)}T12:00:00Z`)
  if (Number.isNaN(date.valueOf())) return String(value)
  return new Intl.DateTimeFormat('id-ID', {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
  }).format(date)
}

// Popup detail tanggal ber-acara (klik sel kalender). Isi di-escape karena
// judul dan kategori adalah data yang diinput pengguna.

export function versionLabel(status) {
  return ({ ACTIVE: 'Aktif', DRAFT: 'Draf', ARCHIVED: 'Diarsipkan' })[status] || status
}

export function formatDate(value, opts = {}) {
  if (!value) return '-'
  const date = new Date(`${String(value).slice(0, 10)}T12:00:00Z`)
  if (Number.isNaN(date.valueOf())) return '-'
  return new Intl.DateTimeFormat('id-ID', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC', ...opts }).format(date)
}

export function shortDate(value) {
  const date = new Date(`${String(value).slice(0, 10)}T12:00:00Z`)
  return {
    day: new Intl.DateTimeFormat('id-ID', { day: 'numeric', timeZone: 'UTC' }).format(date),
    month: new Intl.DateTimeFormat('id-ID', { month: 'short', timeZone: 'UTC' }).format(date),
  }
}

export function dayNumber(value) {
  return Number(String(value).slice(8, 10))
}

export function cellMonthShort(value) {
  return new Intl.DateTimeFormat('id-ID', { month: 'short', timeZone: 'UTC' })
    .format(new Date(`${String(value).slice(0, 10)}T12:00:00Z`))
}

export function isWeekend(value) {
  const day = new Date(`${String(value).slice(0, 10)}T12:00:00Z`).getUTCDay()
  return day === 0 || day === 6
}
