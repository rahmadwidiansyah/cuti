// Helper format murni (tanggal, angka, label kategori/peran). Dipindah verbatim dari App.vue.
export function roleLabelFor(code) {
  return ({
    EMPLOYEE: 'Pegawai',
    ADMIN: 'Admin',
    HR_ANALYST: 'SDM',
    KASUBAG: 'Kasubag',
    KEPSTA: 'Kepsta',
    PPK: 'PPK',
  })[code] || 'Pegawai'
}

export function formatNumber(value) {
  return new Intl.NumberFormat('id-ID').format(Number(value || 0))
}

export function formatDate(value, options = {}) {
  if (!value) return '—'
  const date = new Date(`${String(value).slice(0, 10)}T12:00:00Z`)
  if (Number.isNaN(date.valueOf())) return '—'
  return new Intl.DateTimeFormat('id-ID', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
    ...options,
  }).format(date)
}

export function formatNotifDate(value) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.valueOf())) return '—'
  return new Intl.DateTimeFormat('id-ID', { day: 'numeric', month: 'short', year: 'numeric' }).format(date)
}

export function formatDateTime(value) {
  if (!value) return '—'
  return new Intl.DateTimeFormat('id-ID', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(value))
}

export function categoryLabel(code) {
  return ({
    PNS_TU: 'PNS · TU',
    PNS: 'PNS · non-TU',
    PPPK_PPNPN_TU: 'PPPK/PPNPN · TU',
    PPPK_PPNPN: 'PPPK/PPNPN · non-TU',
    KONTRAK: 'Kontrak',
  })[code] || code || '—'
}
