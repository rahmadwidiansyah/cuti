<script setup>
import { computed, nextTick, onMounted, onUnmounted, reactive, ref } from 'vue'
import {
  AlertCircle,
  ArrowLeft,
  Building2,
  CalendarCheck,
  CalendarClock,
  ChevronDown,
  ChevronRight,
  Eye,
  Save,
  Search,
  Users,
  FileText,
  Clock,
  History,
} from 'lucide-vue-next'
import StatusPill from './StatusPill.vue'
import TablePager from './TablePager.vue'
import { statusLabel } from '../status.js'
import { confirmAction, successDialog } from '../sweetalert.js'
const emit = defineEmits(['open-request'])
const props = defineProps({ isAdmin: { type: Boolean, default: false } })

// Tampilan "Penyesuaian kuota" dipulihkan di dalam modul Pegawai & Cuti.
// Endpoint /api/admin/balances sudah tersedia di server dan kini dipakai lagi.
const mode = ref('directory')
const returnMode = ref('directory')
const quotaFormRef = ref(null)
const quotaHighlight = ref(false)
let quotaHighlightTimer = null
const quota = reactive({
  items: [],
  summary: {},
  units: [],
  categories: [],
  years: [],
  periodYear: new Date().getFullYear(),
  loading: false,
  error: '',
  draft: { q: '', unitId: '', category: '', status: '' },
  applied: { q: '', unitId: '', category: '', status: '' },
  page: 0,
})
const quotaPageSize = 15

const loading = ref(false)
const error = ref('')
const notice = ref('')
const items = ref([])
const summary = ref({ total: 0, on_leave: 0, upcoming: 0, units: 0, available_days: 0 })
const units = ref([])
const categories = ref([])
const years = ref([])
const year = ref(new Date().getFullYear())

const draft = reactive({ q: '', unitId: '', category: '', leaveStatus: '' })
const applied = reactive({ q: '', unitId: '', category: '', leaveStatus: '' })
const page = ref(0)
const pageSize = 20

const selectedEmployeeId = ref(null)
const detail = ref(null)
const detailLoading = ref(false)
const detailError = ref('')

const adjustForm = reactive({ deltaDays: '', reason: '', reference: '', submitting: false })
const allocateForm = reactive({ days: 12, reason: 'Alokasi awal kuota cuti tahunan', submitting: false })

// Riwayat pengajuan cuti
const leaveHistory = ref([])
const leaveHistoryLoading = ref(false)

const categoryLabel = {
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

const filtered = computed(() => {
  const term = applied.q.trim().toLocaleLowerCase('id')
  return items.value.filter((item) => {
    if (term && ![item.fullName, item.identity, item.unitName, item.positionName]
      .some(value => String(value || '').toLocaleLowerCase('id').includes(term))) return false
    if (applied.unitId && String(item.unitId) !== applied.unitId) return false
    if (applied.category && item.category !== applied.category) return false
    if (applied.leaveStatus && item.leaveStatus !== applied.leaveStatus) return false
    return true
  })
})
const paged = computed(() => filtered.value.slice(page.value * pageSize, (page.value + 1) * pageSize))
const quotaPaged = computed(() => quota.items.slice(quota.page * quotaPageSize, (quota.page + 1) * quotaPageSize))
const quotaTotalPages = computed(() => Math.max(1, Math.ceil(quota.items.length / quotaPageSize)))

const balance = computed(() => detail.value?.balance || null)
const canAdjust = computed(() => Boolean(detail.value?.canAdjust))
const previewAvailable = computed(() => Number(balance.value?.availableDays || 0) + Number(adjustForm.deltaDays || 0))
const deltaNumber = computed(() => Number(adjustForm.deltaDays || 0))
const adjustmentValid = computed(() =>
  Number.isInteger(deltaNumber.value)
  && deltaNumber.value !== 0
  && adjustForm.reason.trim().length >= 10
  && previewAvailable.value >= 0,
)
const adjustmentHint = computed(() => {
  if (adjustForm.deltaDays === '' || adjustForm.deltaDays === null) return 'Isi jumlah hari. Gunakan angka negatif untuk mengurangi kuota.'
  if (!Number.isInteger(deltaNumber.value) || deltaNumber.value === 0) return 'Perubahan harus bilangan bulat dan tidak boleh nol.'
  if (previewAvailable.value < 0) return `Saldo tersedia hanya ${balance.value?.availableDays ?? 0} hari, pengurangan ini membuat saldo negatif.`
  if (adjustForm.reason.trim().length < 10) return 'Alasan wajib diisi minimal 10 karakter agar perubahan dapat diaudit.'
  return ''
})

function num(value) {
  if (value === null || value === undefined || value === '') return '—'
  return nf.format(Number(value))
}

function signed(value) {
  const number = Number(value || 0)
  return number > 0 ? `+${nf.format(number)}` : nf.format(number)
}

function initials(name) {
  return String(name || '')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map(part => part[0].toUpperCase())
    .join('') || '?'
}

function formatRange(item) {
  const leave = item.currentLeave
  if (!leave?.startDate) return '-'
  const start = new Date(`${String(leave.startDate).slice(0, 10)}T12:00:00Z`)
  const end = new Date(`${String(leave.endDate).slice(0, 10)}T12:00:00Z`)
  if (Number.isNaN(start.valueOf()) || Number.isNaN(end.valueOf())) return '-'
  const part = (date) => `${date.getUTCDate()} ${monthShort[date.getUTCMonth()]}`
  return `${part(start)}-${part(end)} ${end.getUTCFullYear()}`
}

function dateText(value) {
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

function formatDate(value) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.valueOf())) return '—'
  return new Intl.DateTimeFormat('id-ID', { day: 'numeric', month: 'short', year: 'numeric' }).format(date)
}

function formatDateTime(value) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.valueOf())) return '—'
  return new Intl.DateTimeFormat('id-ID', {
    day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
  }).format(date)
}

function transactionLabel(type) {
  return transactionLabels[type] || type || '—'
}

function transactionTone(days) {
  if (Number(days) > 0) return 'success'
  if (Number(days) < 0) return 'danger'
  return 'neutral'
}

async function api(path, options = {}) {
  const response = await fetch(`/api${path}`, {
    credentials: 'same-origin',
    ...options,
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
  })
  const data = await response.json().catch(() => null)
  if (!response.ok) {
    const failure = new Error(data?.error || `Permintaan gagal (${response.status}).`)
    failure.details = data?.details || null
    throw failure
  }
  return data
}

async function load() {
  loading.value = true
  error.value = ''
  try {
    const result = await api(`/directory?year=${year.value}&limit=50`)
    items.value = result.items || []
    summary.value = result.summary || summary.value
    units.value = result.units || []
    categories.value = result.categories || []
    years.value = (result.years || []).map(Number)
    if (!years.value.includes(year.value)) {
      years.value = [...years.value, year.value].sort((a, b) => b - a)
    }
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Gagal memuat direktori pegawai.'
  } finally {
    loading.value = false
  }
}

async function loadDetail() {
  if (!selectedEmployeeId.value) return
  detailLoading.value = true
  detailError.value = ''
  try {
    detail.value = await api(`/directory/${selectedEmployeeId.value}?year=${year.value}`)
    if (!detail.value.balance) allocateForm.days = 12
    await loadLeaveHistory()
  } catch (cause) {
    detailError.value = cause instanceof Error ? cause.message : 'Gagal memuat rincian pegawai.'
  } finally {
    detailLoading.value = false
  }
}

async function loadLeaveHistory() {
  if (!selectedEmployeeId.value) return
  leaveHistoryLoading.value = true
  try {
    const result = await api(`/requests?employee_id=${selectedEmployeeId.value}&year=${year.value}&limit=50`)
    // API mengembalikan snake_case; normalisasi ke camelCase untuk template
    leaveHistory.value = (result.items || []).map(item => ({
      id: item.id,
      requestNumber: item.request_number,
      leaveTypeName: item.leave_type_name,
      startDate: item.start_date,
      endDate: item.end_date,
      requestedWorkingDays: item.requested_working_days,
      status: item.status,
      submittedAt: item.submitted_at,
    }))
  } catch (cause) {
    console.warn('Gagal memuat riwayat pengajuan:', cause)
    leaveHistory.value = []
  } finally {
    leaveHistoryLoading.value = false
  }
}

function applyFilters() {
  Object.assign(applied, draft)
  page.value = 0
}

function resetFilters() {
  Object.assign(draft, { q: '', unitId: '', category: '', leaveStatus: '' })
  Object.assign(applied, { q: '', unitId: '', category: '', leaveStatus: '' })
  page.value = 0
}

function applyQuotaFilters() {
  Object.assign(quota.applied, quota.draft)
  quota.page = 0
  return loadQuota()
}

function resetQuotaFilters() {
  Object.assign(quota.draft, { q: '', unitId: '', category: '', status: '' })
  Object.assign(quota.applied, { q: '', unitId: '', category: '', status: '' })
  quota.page = 0
  return loadQuota()
}

async function loadQuota() {
  if (!props.isAdmin) return
  quota.loading = true
  quota.error = ''
  const params = new URLSearchParams({
    year: String(year.value),
    limit: '100',
    offset: '0',
  })
  for (const [key, value] of Object.entries(quota.applied)) {
    if (value) params.set(key === 'unitId' ? 'unitId' : key, String(value))
  }
  try {
    const result = await api(`/admin/balances?${params}`)
    quota.items = result.items || []
    quota.summary = result.summary || {}
    quota.units = result.units || []
    quota.categories = result.categories || []
    quota.years = (result.years || []).map(Number)
    quota.periodYear = result.periodYear || year.value
    if (!quota.years.includes(year.value)) quota.years = [...quota.years, year.value].sort((a, b) => b - a)
  } catch (cause) {
    quota.error = cause instanceof Error ? cause.message : 'Gagal memuat penyesuaian kuota.'
    quota.items = []
  } finally {
    quota.loading = false
  }
}

async function switchMode(next) {
  if (next === mode.value) return
  mode.value = next
  notice.value = ''
  if (next === 'quota') await loadQuota()
}

async function openQuotaDetail(item) {
  if (!item?.employeeId) return
  await openDetail(item, true)
  await nextTick()
  quotaFormRef.value?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  quotaFormRef.value?.querySelector('#peg-delta, #peg-allocate-days')?.focus({ preventScroll: true })
  quotaHighlight.value = true
  clearTimeout(quotaHighlightTimer)
  quotaHighlightTimer = setTimeout(() => { quotaHighlight.value = false }, 1800)
}

async function changeYear(event) {
  const next = Number(event.target.value)
  if (!Number.isInteger(next) || next === year.value) return
  year.value = next
  page.value = 0
  notice.value = ''
  detailError.value = ''
  await load()
  if (mode.value === 'quota') await loadQuota()
  if (selectedEmployeeId.value) await loadDetail()
}

async function openDetail(item, fromQuota = false) {
  selectedEmployeeId.value = item.employeeId
  returnMode.value = fromQuota ? 'quota' : 'directory'
  quotaHighlight.value = false
  detail.value = null
  notice.value = ''
  detailError.value = ''
  Object.assign(adjustForm, { deltaDays: '', reason: '', reference: '', submitting: false })
  Object.assign(allocateForm, { days: 12, reason: 'Alokasi awal kuota cuti tahunan', submitting: false })
  await loadDetail()
}

function closeDetail() {
  selectedEmployeeId.value = null
  detail.value = null
  detailLoading.value = false
  detailError.value = ''
  notice.value = ''
  leaveHistory.value = []
  Object.assign(adjustForm, { deltaDays: '', reason: '', reference: '', submitting: false })
  if (returnMode.value === 'quota') {
    mode.value = 'quota'
    returnMode.value = 'directory'
    loadQuota()
  }
}

function selectHistoryRequest(requestId) {
  emit('open-request', requestId)
}

function makeIdempotencyKey(prefix) {
  const random = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`
  return `${prefix}:${selectedEmployeeId.value}:${year.value}:${random}`
}

async function submitAdjustment() {
  if (!selectedEmployeeId.value || adjustForm.submitting) return
  detailError.value = ''
  notice.value = ''
  if (!adjustmentValid.value) {
    detailError.value = adjustmentHint.value || 'Periksa kembali isian penyesuaian.'
    return
  }
  const ok = await confirmAction({
    title: 'Simpan penyesuaian saldo ini?',
    text: `Saldo ${detail.value?.employee?.fullName || 'pegawai'} ${deltaNumber.value > 0 ? 'bertambah' : 'berkurang'} ${Math.abs(deltaNumber.value)} hari dan tercatat pada riwayat transaksi.`,
    confirmText: 'Ya, simpan',
  })
  if (!ok) return
  adjustForm.submitting = true
  try {
    const result = await api(`/admin/balances/${selectedEmployeeId.value}/adjustment`, {
      method: 'POST',
      body: JSON.stringify({
        year: year.value,
        deltaDays: deltaNumber.value,
        reason: adjustForm.reason.trim(),
        reference: adjustForm.reference.trim() || null,
        idempotencyKey: makeIdempotencyKey('ADJ'),
      }),
    })
    notice.value = result.message || 'Penyesuaian kuota tersimpan.'
    Object.assign(adjustForm, { deltaDays: '', reason: '', reference: '', submitting: false })
    await Promise.all([loadDetail(), load(), ...(returnMode.value === 'quota' ? [loadQuota()] : [])])
    await successDialog({
      title: 'Penyesuaian tersimpan',
      text: result.message || 'Penyesuaian kuota tercatat pada riwayat transaksi saldo.',
    })
  } catch (cause) {
    detailError.value = cause instanceof Error ? cause.message : 'Gagal menyimpan penyesuaian.'
  } finally {
    adjustForm.submitting = false
  }
}

async function submitAllocation() {
  if (!selectedEmployeeId.value || allocateForm.submitting) return
  detailError.value = ''
  notice.value = ''
  if (!Number.isInteger(Number(allocateForm.days)) || Number(allocateForm.days) < 1 || Number(allocateForm.days) > 365) {
    detailError.value = 'Jumlah hari alokasi harus bilangan bulat antara 1 dan 365.'
    return
  }
  const ok = await confirmAction({
    title: 'Alokasikan saldo tahunan ini?',
    text: `${allocateForm.days} hari saldo dialokasikan untuk ${detail.value?.employee?.fullName || 'pegawai'} pada tahun ${year.value}.`,
    confirmText: 'Ya, alokasikan',
  })
  if (!ok) return
  allocateForm.submitting = true
  try {
    const result = await api(`/admin/balances/${selectedEmployeeId.value}/allocation`, {
      method: 'POST',
      body: JSON.stringify({
        year: year.value,
        days: Number(allocateForm.days),
        reason: allocateForm.reason.trim(),
      }),
    })
    notice.value = result.message || 'Saldo berhasil dialokasikan.'
    await Promise.all([loadDetail(), load(), ...(returnMode.value === 'quota' ? [loadQuota()] : [])])
    await successDialog({
      title: 'Alokasi tersimpan',
      text: result.message || 'Saldo tahunan berhasil dialokasikan.',
    })
  } catch (cause) {
    detailError.value = cause instanceof Error ? cause.message : 'Gagal mengalokasikan saldo.'
  } finally {
    allocateForm.submitting = false
  }
}

function onKeydown(event) {
  if (event.key === 'Escape' && selectedEmployeeId.value) closeDetail()
}

onMounted(() => {
  load()
  window.addEventListener('keydown', onKeydown)
})
onUnmounted(() => {
  window.removeEventListener('keydown', onKeydown)
  clearTimeout(quotaHighlightTimer)
})
</script>

<template>
  <section class="admin-directory">
    <div v-if="!selectedEmployeeId && isAdmin" class="peg-view-tabs" role="tablist" aria-label="Tampilan Pegawai &amp; Cuti">
      <button type="button" role="tab" :aria-selected="mode === 'directory'" :class="{ active: mode === 'directory' }" @click="switchMode('directory')">
        Direktori pegawai
      </button>
      <button type="button" role="tab" :aria-selected="mode === 'quota'" :class="{ active: mode === 'quota' }" @click="switchMode('quota')">
        Penyesuaian kuota
      </button>
    </div>

    <template v-if="!selectedEmployeeId">
      <template v-if="mode === 'directory'">
      <p v-if="error" class="peg-error" role="alert">
        {{ error }}
        <button class="text-button" type="button" @click="load">Coba lagi</button>
      </p>
      <p v-if="loading && !items.length" class="peg-loading" role="status">Memuat direktori pegawai…</p>

      <div class="peg-metrics">
        <article class="peg-metric">
          <div>
            <p>Total pegawai</p>
            <strong>{{ summary.total || 0 }} <span>pegawai</span></strong>
            <small>{{ num(summary.available_days) }} hari tersedia</small>
          </div>
          <span class="peg-icon tone-blue"><Users :size="16" aria-hidden="true" /></span>
        </article>
        <article class="peg-metric">
          <div><p>Sedang cuti</p><strong>{{ summary.on_leave || 0 }} <span>pegawai</span></strong></div>
          <span class="peg-icon tone-red"><CalendarCheck :size="16" aria-hidden="true" /></span>
        </article>
        <article class="peg-metric">
          <div><p>Cuti berikutnya</p><strong>{{ summary.upcoming || 0 }} <span>pengajuan</span></strong></div>
          <span class="peg-icon tone-green"><CalendarClock :size="16" aria-hidden="true" /></span>
        </article>
        <article class="peg-metric">
          <div><p>Unit kerja</p><strong>{{ summary.units || 0 }} <span>unit</span></strong></div>
          <span class="peg-icon tone-amber"><Building2 :size="16" aria-hidden="true" /></span>
        </article>
      </div>

      <form class="peg-filters" @submit.prevent="applyFilters">
        <label class="peg-select peg-year">
          <span class="sr-only">Periode tahun</span>
          <select :value="year" @change="changeYear">
            <option v-for="option in years" :key="option" :value="option">Periode {{ option }}</option>
          </select>
          <ChevronDown :size="14" aria-hidden="true" />
        </label>
        <label class="peg-search">
          <Search :size="14" aria-hidden="true" />
          <span class="sr-only">Cari nama pegawai</span>
          <input v-model="draft.q" type="search" placeholder="Cari nama atau NIP…" />
        </label>
        <label class="peg-select peg-flex">
          <span class="sr-only">Unit kerja</span>
          <select v-model="draft.unitId">
            <option value="">Semua unit kerja</option>
            <option v-for="unit in units" :key="unit.id" :value="String(unit.id)">{{ unit.unit_name }}</option>
          </select>
          <ChevronDown :size="14" aria-hidden="true" />
        </label>
        <label class="peg-select peg-flex">
          <span class="sr-only">Kategori pegawai</span>
          <select v-model="draft.category">
            <option value="">Semua kategori</option>
            <option v-for="category in categories" :key="category.code" :value="category.code">
              {{ categoryLabel[category.code] || category.code }}
            </option>
          </select>
          <ChevronDown :size="14" aria-hidden="true" />
        </label>
        <label class="peg-select peg-flex">
          <span class="sr-only">Status cuti</span>
          <select v-model="draft.leaveStatus">
            <option value="">Semua status cuti</option>
            <option value="ON_LEAVE">Sedang cuti</option>
            <option value="UPCOMING">Cuti berikutnya</option>
            <option value="NONE">Tidak cuti</option>
          </select>
          <ChevronDown :size="14" aria-hidden="true" />
        </label>
        <button class="button button-primary" type="submit">Terapkan</button>
        <button class="button button-quiet" type="button" @click="resetFilters">Reset</button>
      </form>

      <section class="peg-table-panel panel-flex" aria-label="Daftar pegawai dan saldo cuti">
        <table class="peg-table">
          <thead>
            <tr>
              <th>ID peg.</th><th>Pegawai</th><th>Unit kerja</th>
              <th>Sisa tahunan</th><th>Sakit</th><th>Alasan penting</th>
              <th>Status cuti</th><th>Cuti aktif / berikutnya</th><th aria-label="Lihat"></th>
            </tr>
          </thead>
          <tbody v-if="paged.length">
            <tr v-for="item in paged" :key="item.employeeId">
              <td class="peg-identity peg-tabular">{{ item.identity || '—' }}</td>
              <td>
                <div class="peg-person">
                  <span class="peg-avatar" aria-hidden="true">{{ initials(item.fullName) }}</span>
                  <span>
                    <strong>{{ item.fullName }}</strong>
                    <small class="peg-category-ellipsis" :title="`${categoryLabel[item.category] || item.category} · ${item.profession || item.positionName || ''}`">{{ categoryLabel[item.category] || item.category }} · {{ item.profession || item.positionName || '—' }}</small>
                  </span>
                </div>
              </td>
              <td class="peg-unit-ellipsis" :title="item.unitName || ''">{{ item.unitName || '—' }}</td>
              <td>
                <template v-if="item.balanceId">
                  <strong class="peg-days peg-tabular">{{ num(item.availableDays) }} <span class="peg-sub">dari {{ num(item.allocatedDays) }}</span></strong>
                  <small v-if="Number(item.adjustmentDays) !== 0" class="peg-days-note" :class="{ 'peg-positive': Number(item.adjustmentDays) > 0, 'peg-negative': Number(item.adjustmentDays) < 0 }">
                    penyesuaian {{ signed(item.adjustmentDays) }}
                  </small>
                </template>
                <span v-else class="peg-muted">—</span>
              </td>
              <td class="peg-tabular">{{ item.sickDaysUsed ?? '—' }}</td>
              <td class="peg-tabular">{{ item.importantReasonDaysUsed ?? '—' }}</td>
              <td><StatusPill :status="item.leaveStatus" /></td>
              <td>
                <span v-if="item.currentLeave?.startDate" class="peg-leave-range">{{ formatRange(item) }}</span>
                <span v-else class="peg-muted">—</span>
              </td>
              <td>
                <button class="peg-icon-button" type="button" :aria-label="`Lihat detail ${item.fullName}`" @click="openDetail(item)">
                  <Eye :size="14" aria-hidden="true" />
                </button>
              </td>
            </tr>
          </tbody>
        </table>

        <div v-if="paged.length" class="peg-cards">
          <article v-for="item in paged" :key="`card-${item.employeeId}`" class="peg-card">
            <div class="peg-card-head">
              <span class="peg-avatar" aria-hidden="true">{{ initials(item.fullName) }}</span>
              <div class="peg-card-person">
                <strong>{{ item.fullName }}</strong>
                <small>{{ item.identity || 'NIP tidak tersedia' }}</small>
                <small>{{ categoryLabel[item.category] || item.category }} · {{ item.unitName || 'Unit tidak tersedia' }}</small>
              </div>
              <StatusPill :status="item.leaveStatus" />
            </div>
            <dl class="peg-card-facts">
              <div><dt>Sisa tahunan</dt><dd>{{ item.balanceId ? `${num(item.availableDays)} dari ${num(item.allocatedDays)}` : '—' }}</dd></div>
              <div><dt>Sakit</dt><dd>{{ item.sickDaysUsed ?? '—' }}</dd></div>
              <div><dt>Alasan penting</dt><dd>{{ item.importantReasonDaysUsed ?? '—' }}</dd></div>
              <div><dt>Cuti aktif</dt><dd class="peg-card-leave-inline">{{ formatRange(item) || '—' }}</dd></div>
            </dl>
            <p class="peg-card-leave">{{ formatRange(item) }}</p>
            <button class="button button-small button-secondary" type="button" @click="openDetail(item)">
              <Eye :size="14" aria-hidden="true" /> Lihat detail
            </button>
          </article>
        </div>

        <p v-if="!paged.length && !loading" class="peg-empty">
          {{ items.length ? 'Tidak ada pegawai yang cocok dengan filter ini. Ubah filter atau tekan Reset.' : 'Belum ada data pegawai dalam lingkup akses Anda.' }}
        </p>
        <TablePager :page="page" :total="filtered.length" :page-size="pageSize" label="pegawai" @change="p => page = p" />
      </section>
      </template>

      <template v-else>
        <section class="peg-quota-panel">
          <header class="peg-panel-heading">
            <div>
              <h2>Penyesuaian kuota</h2>
              <p>Alokasikan saldo awal atau tambah/kurangi kuota tahunan pegawai. Setiap perubahan tercatat di riwayat transaksi.</p>
            </div>
          </header>

          <div class="peg-metrics">
            <article class="peg-metric">
              <div><p>Total pegawai</p><strong>{{ num(quota.summary.total) }} <span>pegawai</span></strong></div>
              <span class="peg-icon tone-blue"><Users :size="16" aria-hidden="true" /></span>
            </article>
            <article class="peg-metric">
              <div><p>Memiliki saldo</p><strong>{{ num(quota.summary.withBalance) }} <span>pegawai</span></strong></div>
              <span class="peg-icon tone-green"><CalendarCheck :size="16" aria-hidden="true" /></span>
            </article>
            <article class="peg-metric">
              <div><p>Total kuota</p><strong>{{ num(quota.summary.allocatedDays) }} <span>hari</span></strong><small>penyesuaian {{ signed(quota.summary.adjustmentDays) }}</small></div>
              <span class="peg-icon tone-amber"><Building2 :size="16" aria-hidden="true" /></span>
            </article>
            <article class="peg-metric">
              <div><p>Saldo tersedia</p><strong>{{ num(quota.summary.availableDays) }} <span>hari</span></strong></div>
              <span class="peg-icon tone-blue"><CalendarClock :size="16" aria-hidden="true" /></span>
            </article>
          </div>

          <form class="peg-filters" @submit.prevent="applyQuotaFilters">
            <label class="peg-select peg-year">
              <span class="sr-only">Periode tahun</span>
              <select :value="year" @change="changeYear">
                <option v-for="option in quota.years" :key="option" :value="option">Periode {{ option }}</option>
              </select>
              <ChevronDown :size="14" aria-hidden="true" />
            </label>
            <label class="peg-search">
              <Search :size="14" aria-hidden="true" />
              <span class="sr-only">Cari nama pegawai</span>
              <input v-model="quota.draft.q" type="search" placeholder="Cari nama atau NIP…" />
            </label>
            <label class="peg-select peg-flex">
              <span class="sr-only">Unit kerja</span>
              <select v-model="quota.draft.unitId">
                <option value="">Semua unit kerja</option>
                <option v-for="unit in quota.units" :key="unit.id" :value="String(unit.id)">{{ unit.unit_name }}</option>
              </select>
              <ChevronDown :size="14" aria-hidden="true" />
            </label>
            <label class="peg-select peg-flex">
              <span class="sr-only">Kategori pegawai</span>
              <select v-model="quota.draft.category">
                <option value="">Semua kategori</option>
                <option v-for="category in quota.categories" :key="category.code" :value="category.code">
                  {{ categoryLabel[category.code] || category.code }}
                </option>
              </select>
              <ChevronDown :size="14" aria-hidden="true" />
            </label>
            <label class="peg-select peg-flex">
              <span class="sr-only">Status pegawai</span>
              <select v-model="quota.draft.status">
                <option value="">Semua status</option>
                <option value="ACTIVE">Aktif</option>
                <option value="INACTIVE">Nonaktif</option>
              </select>
              <ChevronDown :size="14" aria-hidden="true" />
            </label>
            <button class="button button-primary" type="submit">Terapkan</button>
            <button class="button button-quiet" type="button" @click="resetQuotaFilters">Reset</button>
          </form>

          <p v-if="quota.error" class="peg-error" role="alert">
            {{ quota.error }}
            <button class="text-button" type="button" @click="loadQuota">Coba lagi</button>
          </p>
          <p v-if="quota.loading" class="peg-loading" role="status">Memuat penyesuaian kuota…</p>

          <section class="peg-table-panel panel-flex" aria-label="Daftar kuota cuti pegawai">
            <table class="peg-table peg-quota-table">
              <thead>
                <tr>
                  <th>Pegawai</th><th>Unit</th><th>Kategori</th><th>Kuota awal</th>
                  <th>Penyesuaian</th><th>Terpakai</th><th>Reservasi</th><th>Tersedia</th>
                  <th>Terakhir diubah</th><th style="width:108px">Aksi</th>
                </tr>
              </thead>
              <tbody v-if="quotaPaged.length">
                <tr v-for="item in quotaPaged" :key="item.employeeId">
                  <td>
                    <div class="peg-person">
                      <span class="peg-avatar" aria-hidden="true">{{ initials(item.fullName) }}</span>
                      <span><strong>{{ item.fullName }}</strong><small>{{ item.identity || 'NIP tidak tersedia' }}</small></span>
                    </div>
                  </td>
                  <td class="peg-unit-ellipsis" :title="item.unitName || ''">{{ item.unitName || '—' }}</td>
                  <td class="peg-category-cell" :title="categoryLabel[item.category] || item.category">
                    {{ categoryLabel[item.category] || item.category }}
                  </td>
                  <td class="peg-tabular peg-muted">{{ item.balanceId ? num(item.allocatedDays) : '—' }}</td>
                  <td class="peg-tabular" :class="{ 'peg-positive': Number(item.adjustmentDays) > 0, 'peg-negative': Number(item.adjustmentDays) < 0 }">
                    {{ item.balanceId ? signed(item.adjustmentDays) : '—' }}
                  </td>
                  <td class="peg-tabular peg-muted">{{ item.balanceId ? num(item.usedDays) : '—' }}</td>
                  <td class="peg-tabular peg-muted">{{ item.balanceId ? num(item.reservedDays) : '—' }}</td>
                  <td class="peg-tabular"><strong>{{ item.balanceId ? num(item.availableDays) : '—' }}</strong></td>
                  <td class="peg-tabular">{{ dateText(item.lastAdjustmentAt) }}</td>
                  <td>
                    <button class="button button-small button-secondary" type="button" @click="openQuotaDetail(item)">
                      Atur kuota
                    </button>
                  </td>
                </tr>
              </tbody>
            </table>

            <div class="peg-cards">
              <article v-for="item in quotaPaged" :key="`quota-${item.employeeId}`" class="peg-card">
                <div class="peg-card-head">
                  <span class="peg-avatar" aria-hidden="true">{{ initials(item.fullName) }}</span>
                  <div class="peg-card-person">
                    <strong>{{ item.fullName }}</strong>
                    <small>{{ item.identity || 'NIP tidak tersedia' }}</small>
                    <small>{{ categoryLabel[item.category] || item.category }} · {{ item.unitName || 'Unit tidak tersedia' }}</small>
                  </div>
                </div>
                <dl class="peg-card-facts">
                  <div><dt>Kuota</dt><dd>{{ item.balanceId ? num(item.allocatedDays) : '—' }}</dd></div>
                  <div><dt>Penyesuaian</dt><dd>{{ item.balanceId ? signed(item.adjustmentDays) : '—' }}</dd></div>
                  <div><dt>Terpakai</dt><dd>{{ item.balanceId ? num(item.usedDays) : '—' }}</dd></div>
                  <div><dt>Tersedia</dt><dd>{{ item.balanceId ? num(item.availableDays) : '—' }}</dd></div>
                </dl>
                <button class="button button-small button-secondary" type="button" @click="openQuotaDetail(item)">
                  Atur kuota
                </button>
              </article>
            </div>

            <p v-if="!quotaPaged.length && !quota.loading" class="peg-empty">
              {{ quota.error ? 'Data belum dapat dimuat.' : 'Tidak ada pegawai yang cocok dengan filter ini.' }}
            </p>
            <TablePager :page="quota.page" :total="quota.items.length" :page-size="quotaPageSize" label="pegawai" @change="p => quota.page = p" />
          </section>
        </section>
      </template>
    </template>

    <template v-else>
      <div class="peg-detail-heading">
        <button class="button button-quiet button-small" type="button" @click="closeDetail">
          <ArrowLeft :size="15" aria-hidden="true" /> {{ returnMode === 'quota' ? 'Kembali ke penyesuaian kuota' : 'Kembali ke daftar' }}
        </button>
        <label class="peg-select peg-year peg-year-inline">
          <span class="sr-only">Periode tahun</span>
          <select :value="year" @change="changeYear">
            <option v-for="option in years" :key="option" :value="option">Periode {{ option }}</option>
          </select>
          <ChevronDown :size="14" aria-hidden="true" />
        </label>
      </div>

      <p v-if="notice" class="peg-alert peg-alert-success" role="status">{{ notice }}</p>
      <p v-if="detailError" class="peg-alert peg-alert-danger" role="alert">{{ detailError }}</p>
      <p v-if="detailLoading && !detail" class="peg-loading" role="status">Memuat rincian pegawai…</p>

      <template v-if="detail && !detailLoading">
        <section v-if="returnMode === 'quota'" class="peg-quota-context">
          <p class="eyebrow">PENYESUAIAN KUOTA · {{ detail.periodYear }}</p>
          <h2>Penyesuaian kuota — {{ detail.employee.fullName }}</h2>
          <p>Atur jumlah cuti tahunan pegawai ini. Setiap perubahan tercatat pada riwayat transaksi.</p>
        </section>

        <section class="peg-person-card">
          <span class="peg-avatar peg-avatar-lg" aria-hidden="true">{{ initials(detail.employee.fullName) }}</span>
          <div class="peg-person-identity">
            <h2>{{ detail.employee.fullName }}</h2>
            <p>{{ detail.employee.identity || 'NIP tidak tersedia' }} · {{ categoryLabel[detail.employee.category] || detail.employee.category }}</p>
            <p>{{ detail.employee.unitName || 'Unit tidak tersedia' }} · {{ detail.employee.positionName || 'Jabatan tidak tersedia' }}</p>
            <p v-if="detail.employee.teamNames">Tim kerja: {{ detail.employee.teamNames }}</p>
          </div>
          <div class="peg-person-badges">
            <StatusPill :status="detail.employee.employmentStatus === 'ACTIVE' ? 'ACTIVE' : 'INACTIVE'" />
            <StatusPill :status="detail.employee.leaveStatus" />
          </div>
        </section>

        <template v-if="balance">
          <div class="peg-detail-metrics">
            <div class="peg-detail-metric">
              <p class="peg-detail-metric-label">Alokasi + Carry-over</p>
              <p class="peg-detail-metric-value">{{ num((balance.allocatedDays || 0) + (balance.carryOverDays || 0)) }}</p>
              <small>hari</small>
            </div>
            <div class="peg-detail-metric">
              <p class="peg-detail-metric-label">Penyesuaian Admin</p>
              <p class="peg-detail-metric-value" :class="{ 'peg-positive': Number(balance.adjustmentDays) > 0, 'peg-negative': Number(balance.adjustmentDays) < 0 }">{{ signed(balance.adjustmentDays) }}</p>
              <small>hari</small>
            </div>
            <div class="peg-detail-metric">
              <p class="peg-detail-metric-label">Terpakai &amp; Reservasi</p>
              <p class="peg-detail-metric-value" style="color:var(--warning-text)">{{ num((balance.usedDays || 0) + (balance.reservedDays || 0)) }}</p>
              <small>hari</small>
            </div>
            <div class="peg-detail-metric">
              <p class="peg-detail-metric-label">Tersedia Sekarang</p>
              <p class="peg-detail-metric-value" style="color:var(--primary-dark)">{{ num(balance.availableDays ?? 0) }}</p>
              <small>hari</small>
            </div>
          </div>
        </template>

        <div class="peg-detail-grid" :class="{ 'peg-quota-focus': returnMode === 'quota' }">
          <div class="peg-detail-main">
            <section class="peg-panel peg-balance-panel">
              <header class="peg-panel-heading">
                <div>
                  <h3>Saldo cuti tahunan {{ detail.periodYear }}</h3>
                  <p>Perubahan hanya lewat transaksi ledger agar dapat diaudit.</p>
                </div>
              </header>

              <template v-if="balance">
                <div class="peg-hero">
                  <div class="peg-hero-available">
                    <span>Tersedia</span>
                    <strong>{{ num(balance.availableDays) }}</strong>
                    <small>hari</small>
                  </div>
                  <div class="peg-composition">
                    <div><span>Kuota awal</span><strong>{{ num(balance.allocatedDays) }}</strong></div>
                    <div><span>Penyesuaian</span><strong :class="{ 'peg-positive': Number(balance.adjustmentDays) > 0, 'peg-negative': Number(balance.adjustmentDays) < 0 }">{{ signed(balance.adjustmentDays) }}</strong></div>
                    <div><span>Carry-over</span><strong>{{ num(balance.carryOverDays) }}</strong></div>
                    <div><span>Terpakai</span><strong>{{ num(balance.usedDays) }}</strong></div>
                    <div><span>Reservasi</span><strong>{{ num(balance.reservedDays) }}</strong></div>
                  </div>
                </div>
                <p class="peg-formula">Saldo tersedia = kuota awal + penyesuaian + carry-over − terpakai − reservasi.</p>
              </template>

              <div v-else class="peg-empty-state">
                <span class="peg-icon tone-amber"><AlertCircle :size="18" aria-hidden="true" /></span>
                <div>
                  <strong>Saldo belum dialokasikan</strong>
                  <p>{{ canAdjust ? 'Alokasikan kuota awal terlebih dahulu. Setelah itu penyesuaian dapat dicatat sebagai transaksi ledger.' : 'Pegawai ini belum memiliki saldo cuti tahunan untuk periode tersebut.' }}</p>
                </div>
              </div>
            </section>

            <section v-if="balance && canAdjust" class="peg-panel peg-ledger-panel">
              <header class="peg-panel-heading">
                <div>
                  <h3>Riwayat transaksi</h3>
                  <p>Urut terbaru. Saldo berjalan dihitung dari seluruh transaksi periode ini.</p>
                </div>
              </header>
              <p v-if="detail.ledger.length" class="peg-ledger-hint">Geser tabel ke samping untuk melihat kolom lainnya.</p>
              <div v-if="detail.ledger.length" class="peg-ledger-wrap">
                <table class="peg-ledger">
                  <thead>
                    <tr>
                      <th>Tanggal</th>
                      <th>Transaksi</th>
                      <th class="peg-number">Perubahan</th>
                      <th class="peg-number">Saldo</th>
                      <th>Alasan</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="entry in detail.ledger" :key="entry.id">
                      <td class="peg-nowrap">{{ dateText(entry.occurredAt) }}</td>
                      <td>
                        <strong>{{ transactionLabel(entry.transactionType) }}</strong>
                        <small v-if="entry.requestNumber">{{ entry.requestNumber }}</small>
                      </td>
                      <td class="peg-number">
                        <span class="peg-delta" :class="`tone-${transactionTone(entry.days)}`">{{ signed(entry.days) }}</span>
                      </td>
                      <td class="peg-number">{{ num(entry.balanceAfter) }}</td>
                      <td>
                        <span class="peg-reason">{{ entry.reason || '—' }}</span>
                        <small v-if="entry.availableBefore !== null">Saldo {{ num(entry.availableBefore) }} → {{ num(entry.availableAfter) }}</small>
                        <small v-if="entry.actorName">oleh {{ entry.actorName }}</small>
                        <small v-if="entry.reference">Referensi: {{ entry.reference }}</small>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <p v-else class="peg-empty">Belum ada transaksi pada periode ini.</p>
            </section>

            <!-- Riwayat pengajuan cuti -->
            <section class="peg-panel">
              <header class="peg-panel-heading">
                <div>
                  <h3><History :size="16" /> Riwayat pengajuan cuti</h3>
                  <p>Klik pengajuan untuk melihat detail, alasan, lampiran, dan pratinjau formulir.</p>
                </div>
              </header>
              <div v-if="leaveHistoryLoading" class="peg-history-loading">
                <span class="peg-spinner" aria-hidden="true"></span>
                <span>Memuat riwayat…</span>
              </div>
              <div v-else-if="leaveHistory.length" class="peg-history-list">
                <div
                  v-for="req in leaveHistory"
                  :key="req.id"
                  class="peg-history-item"
                  @click="selectHistoryRequest(req.id)"
                >
                  <div class="peg-history-main">
                    <div class="peg-history-header">
                      <strong>{{ req.requestNumber }}</strong>
                      <StatusPill :status="req.status" />
                    </div>
                    <div class="peg-history-meta">
                      <span><FileText :size="12" /> {{ req.leaveTypeName }}</span>
                      <span><Clock :size="12" /> {{ formatDate(req.startDate) }} – {{ formatDate(req.endDate) }}</span>
                      <span>{{ req.requestedWorkingDays }} hari kerja</span>
                      <span v-if="req.submittedAt"><CalendarClock :size="12" /> Diajukan {{ formatDateTime(req.submittedAt) }}</span>
                    </div>
                  </div>
                  <div class="peg-history-actions">
                    <span class="peg-history-go" aria-hidden="true">
                      <ChevronRight :size="14" />
                    </span>
                  </div>
                </div>
              </div>
              <p v-else class="peg-empty">Belum ada pengajuan cuti pada periode ini.</p>
            </section>
          </div>

          <aside class="peg-detail-side">
            <section class="peg-panel">
              <header class="peg-panel-heading">
                <div>
                  <h3>Jadwal cuti</h3>
                  <p>Cuti tahunan yang sedang berjalan atau berikutnya.</p>
                </div>
              </header>
              <div class="peg-leave-summary">
                <strong v-if="detail.employee.currentLeave">{{ formatRange(detail.employee) }}</strong>
                <p v-else>Tidak ada cuti aktif atau berikutnya.</p>
                <small v-if="detail.employee.currentLeave">{{ detail.employee.currentLeave.requestNumber }}</small>
              </div>
            </section>

            <section v-if="canAdjust && balance" ref="quotaFormRef" class="peg-panel peg-form-panel" :class="{ 'peg-form-highlight': quotaHighlight }">
              <header class="peg-panel-heading">
                <div>
                  <h3>Penyesuaian kuota</h3>
                  <p>Tambah atau kurangi saldo dengan alasan yang dapat diaudit.</p>
                </div>
              </header>

              <form class="peg-form" @submit.prevent="submitAdjustment">
                <div class="peg-field">
                  <label for="peg-delta">Perubahan (hari)</label>
                  <input
                    id="peg-delta"
                    v-model="adjustForm.deltaDays"
                    type="number"
                    step="1"
                    min="-365"
                    max="365"
                    inputmode="numeric"
                    placeholder="Contoh: 2 atau -1"
                    :disabled="adjustForm.submitting"
                    aria-describedby="peg-delta-hint"
                  />
                  <small id="peg-delta-hint" class="peg-field-hint">Gunakan angka negatif untuk mengurangi kuota.</small>
                </div>

                <div class="peg-field">
                  <label for="peg-reason">Alasan <span aria-hidden="true">*</span></label>
                  <textarea
                    id="peg-reason"
                    v-model="adjustForm.reason"
                    rows="4"
                    maxlength="500"
                    placeholder="Contoh: Koreksi sisa cuti tahun 2025 berdasarkan surat keputusan."
                    :disabled="adjustForm.submitting"
                    required
                  ></textarea>
                  <small class="peg-field-hint">{{ adjustForm.reason.length }}/500 · minimal 10 karakter</small>
                </div>

                <div class="peg-field">
                  <label for="peg-reference">Referensi dokumen <span class="peg-optional">(opsional)</span></label>
                  <input
                    id="peg-reference"
                    v-model="adjustForm.reference"
                    type="text"
                    maxlength="200"
                    placeholder="Nomor surat atau dasar penyesuaian"
                    :disabled="adjustForm.submitting"
                  />
                </div>

                <div class="peg-preview" :class="{ 'peg-preview-danger': previewAvailable < 0 }">
                  <div>
                    <span>Tersedia saat ini</span>
                    <strong>{{ num(balance.availableDays) }} hari</strong>
                  </div>
                  <div>
                    <span>Setelah penyesuaian</span>
                    <strong>{{ num(previewAvailable) }} hari</strong>
                  </div>
                </div>

                <p v-if="adjustmentHint" class="peg-form-hint" :class="{ 'peg-form-hint-danger': previewAvailable < 0 }">
                  <AlertCircle :size="14" aria-hidden="true" /> {{ adjustmentHint }}
                </p>

                <button class="button button-primary peg-submit" type="submit" :disabled="!adjustmentValid || adjustForm.submitting">
                  <Save :size="15" aria-hidden="true" />
                  {{ adjustForm.submitting ? 'Menyimpan…' : 'Simpan penyesuaian' }}
                </button>
              </form>
            </section>

            <section v-else-if="canAdjust" ref="quotaFormRef" class="peg-panel peg-form-panel" :class="{ 'peg-form-highlight': quotaHighlight }">
              <header class="peg-panel-heading">
                <div>
                  <h3>Alokasikan saldo</h3>
                  <p>Buat saldo awal untuk periode {{ detail.periodYear }}.</p>
                </div>
              </header>
              <form class="peg-form" @submit.prevent="submitAllocation">
                <div class="peg-field">
                  <label for="peg-allocate-days">Kuota awal (hari)</label>
                  <input id="peg-allocate-days" v-model.number="allocateForm.days" type="number" step="1" min="1" max="365" :disabled="allocateForm.submitting" />
                </div>
                <div class="peg-field">
                  <label for="peg-allocate-reason">Alasan</label>
                  <input id="peg-allocate-reason" v-model="allocateForm.reason" type="text" maxlength="500" :disabled="allocateForm.submitting" />
                </div>
                <button class="button button-primary peg-submit" type="submit" :disabled="allocateForm.submitting">
                  <Save :size="15" aria-hidden="true" />
                  {{ allocateForm.submitting ? 'Menyimpan…' : 'Alokasikan saldo' }}
                </button>
              </form>
            </section>

            <section v-else class="peg-panel peg-admin-note">
              <header class="peg-panel-heading">
                <div>
                  <h3>Penyesuaian kuota</h3>
                  <p>Hanya Admin yang dapat menambah atau mengurangi kuota cuti tahunan.</p>
                </div>
              </header>
            </section>
          </aside>
        </div>
      </template>
    </template>
  </section>
</template>

<!--
  Prefix class pakai peg- bukan ad- agar tidak bentrok dengan aturan kosmetik
  EasyList / Brave Shields (mis. ##.ad-panel, ##.ad-card, ##.ad-table, dll.)
  yang bisa menyembunyikan seluruh panel detail tanpa warning.
-->
<style scoped>
.admin-directory {
  display: grid;
  gap: 20px;
  min-width: 0;
}

.peg-view-tabs {
  display: inline-flex; gap: 4px; padding: 4px; width: fit-content; max-width: 100%;
  border: 1px solid var(--border); border-radius: var(--radius-control); background: var(--subtle);
  overflow-x: auto;
}
.peg-view-tabs button {
  min-height: 34px; padding: 0 14px; white-space: nowrap;
  border: 0; border-radius: 8px; background: transparent;
  color: var(--muted); font-size: 12px; font-weight: 600; cursor: pointer;
}
.peg-view-tabs button:hover { color: var(--ink); }
.peg-view-tabs button.active { background: var(--card); color: var(--primary); box-shadow: 0 1px 2px rgb(15 35 46 / 8%); }
.peg-view-tabs button[aria-selected="true"] { font-weight: 700; }

.peg-quota-panel { display: grid; gap: 20px; min-width: 0; }
.peg-quota-panel > .peg-panel-heading h2 { font-size: 20px; }
.peg-quota-table th { white-space: nowrap; }
.peg-quota-table td { white-space: nowrap; }
.peg-quota-table .peg-person { min-width: 180px; }

.peg-error { margin: 0; padding: 12px 14px; border: 1px solid var(--danger-border); border-radius: var(--radius-control); background: var(--danger-bg); color: var(--danger-text); font-size: 13px; }
.peg-loading { margin: 0; color: var(--muted); font-size: 13px; }

.peg-metrics { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 16px; }
.peg-metric {
  display: flex; align-items: flex-start; justify-content: space-between; gap: 12px;
  min-height: 96px; padding: 16px;
  border: 1px solid var(--border); border-radius: var(--radius-panel); background: var(--card);
}
.peg-metric p { margin: 0 0 2px; color: var(--muted); font-size: 10.5px; font-weight: 500; }
.peg-metric strong { color: var(--ink); font-size: 26px; font-weight: 700; line-height: 1.15; font-variant-numeric: tabular-nums; }
.peg-metric strong span { color: var(--muted); font-size: 10.5px; font-weight: 500; }
.peg-metric small { display: block; margin-top: 4px; color: var(--muted); font-size: 10px; }
.peg-icon { width: 34px; height: 34px; flex: 0 0 auto; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center; }
.tone-blue { background: var(--info-bg); color: var(--info-text); }
.tone-red { background: var(--danger-bg); color: var(--danger-text); }
.tone-green { background: var(--success-bg); color: var(--success-text); }
.tone-amber { background: var(--warning-bg); color: var(--warning-text); }
.tone-teal { background: var(--teal-bg); color: var(--teal-text); }
.tone-success { background: var(--success-bg); color: var(--success-text); }
.tone-danger { background: var(--danger-bg); color: var(--danger-text); }
.tone-neutral { background: var(--neutral-bg); color: var(--muted); }

.peg-filters {
  display: flex; align-items: center; flex-wrap: wrap; gap: 12px;
  padding: 12px 16px; border: 1px solid var(--border); border-radius: var(--radius-panel); background: var(--subtle);
}
.peg-filters > label { min-width: 0; position: relative; }
.peg-search {
  display: flex; align-items: center; gap: 8px;
  width: 260px; height: 40px; padding: 0 12px; flex: 0 0 auto;
  border: 1px solid var(--control-border); border-radius: var(--radius-control); color: var(--muted); background: var(--card);
}
.peg-search input { width: 100%; border: 0; background: transparent; color: var(--text); font-size: 13px; }
.peg-select { display: inline-flex; align-items: center; position: relative; }
.peg-select.peg-flex { flex: 1 1 150px; min-width: 0; }
.peg-select select {
  width: 140px; height: 40px; padding: 0 32px 0 12px;
  border: 1px solid var(--control-border); border-radius: var(--radius-control); background: var(--card);
  color: var(--text); font-size: 13px; appearance: none; cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.peg-year { flex: 0 0 auto; }
.peg-year select { width: 140px; }
.peg-select svg { position: absolute; top: 50%; right: 10px; transform: translateY(-50%); color: var(--muted); pointer-events: none; }
.peg-filters .button { min-height: 40px; flex: 0 0 auto; }

.peg-table-panel {
  min-width: 0; border: 1px solid var(--border); border-radius: var(--radius-panel);
  background: var(--card); overflow: hidden;
}
.peg-table { width: 100%; border-collapse: collapse; table-layout: fixed; }
.peg-table th {
  padding: 16px 12px 12px; border-bottom: 1px solid var(--border);
  color: var(--muted); font-size: 9.5px; font-weight: 700; letter-spacing: 0.06em;
  text-align: left; text-transform: uppercase;
}
.peg-table th:nth-child(1) { width: 152px; }
.peg-table th:nth-child(2) { width: 180px; }
.peg-table th:nth-child(3) { width: 120px; }
.peg-table th:nth-child(4) { width: 100px; }
.peg-table th:nth-child(5) { width: 72px; }
.peg-table th:nth-child(6) { width: 96px; }
.peg-table th:nth-child(7) { width: 96px; }
.peg-table th:nth-child(8) { width: 140px; }
.peg-table th:nth-child(9) { width: 48px; }
.peg-table td {
  padding: 10px 12px; border-bottom: 1px solid var(--divider);
  color: var(--text); font-size: 12px; vertical-align: middle;
}
.peg-identity { color: var(--text); font-size: 11px; font-weight: 600; white-space: nowrap; }
.peg-tabular { font-variant-numeric: tabular-nums; }
.peg-muted { color: var(--muted); }
.peg-category-ellipsis { max-width: 150px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; display: block; }
.peg-unit-ellipsis { max-width: 120px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.peg-person { display: flex; align-items: center; gap: 10px; }
.peg-avatar {
  width: 28px; height: 28px; flex: 0 0 auto; border-radius: 50%;
  background: var(--info-bg); color: var(--primary-dark);
  display: inline-flex; align-items: center; justify-content: center; font-size: 10px; font-weight: 600;
}
.peg-avatar-lg { width: 44px; height: 44px; font-size: 14px; }
.peg-person strong { display: block; color: var(--ink); font-size: 11px; font-weight: 600; }
.peg-person small { display: block; margin-top: 2px; color: var(--muted); font-size: 10px; }
.peg-days { display: block; color: var(--ink); font-size: 11px; font-weight: 600; }
.peg-sub { display: inline; color: var(--muted); font-size: 10px; font-weight: 400; margin-left: 2px; }
.peg-days-note { display: block; margin-top: 2px; color: var(--muted); font-size: 10px; }
.peg-positive { color: var(--success-text); }
.peg-negative { color: var(--danger-text); }
.peg-leave-range {
  display: inline-flex; align-items: center; height: 22px; padding: 0 10px;
  border: 1px solid var(--border); border-radius: 999px; background: var(--card);
  color: var(--text); font-size: 10px; font-weight: 600; white-space: nowrap;
}
.peg-icon-button {
  width: 32px; height: 32px; display: inline-flex; align-items: center; justify-content: center;
  border: 0; border-radius: var(--radius-control); background: transparent; color: var(--text); cursor: pointer;
}
.peg-icon-button:hover { background: var(--subtle); }
.peg-empty { margin: 0; padding: 40px 20px; text-align: center; color: var(--muted); font-size: 13px; }
.peg-cards { display: none; }
.peg-card {
  display: grid; gap: 10px; padding: 14px;
  border: 1px solid var(--border); border-radius: var(--radius-panel); background: var(--card);
}
.peg-card-head { display: flex; align-items: flex-start; gap: 10px; }
.peg-card-person { flex: 1 1 auto; min-width: 0; }
.peg-card-person strong { display: block; color: var(--ink); font-size: 12.5px; font-weight: 650; }
.peg-card-person small { display: block; margin-top: 2px; color: var(--muted); font-size: 10px; }
.peg-card-head .status-badge { flex: 0 0 auto; }
.peg-card-facts {
  display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px;
  margin: 0; padding: 10px; border-radius: var(--radius-control); background: var(--canvas);
}
.peg-card-facts dt { color: var(--muted); font-size: 10px; }
.peg-card-facts dd { margin: 2px 0 0; color: var(--ink); font-size: 12px; font-weight: 650; }
.peg-card-leave { margin: 0; color: var(--muted); font-size: 11px; }
.peg-card > .button { justify-content: center; }
.peg-card-leave-inline { display: inline; color: var(--muted); font-size: 11px; }

.peg-detail-heading { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.peg-year-inline select { min-width: 130px; }

.peg-alert { margin: 0; padding: 12px 14px; border: 1px solid transparent; border-radius: var(--radius-control); font-size: 13px; }
.peg-alert-danger { border-color: var(--danger-border); background: var(--danger-bg); color: var(--danger-text); }
.peg-alert-success { border-color: var(--success-border); background: var(--success-bg); color: var(--success-text); }

.peg-quota-context {
  display: grid; gap: 3px; padding: 12px 16px;
  border-left: 3px solid var(--primary); border-radius: var(--radius-control);
  background: var(--primary-tint);
}
.peg-quota-context .eyebrow { margin: 0; color: var(--primary); font-size: 10px; font-weight: 700; letter-spacing: 0.08em; }
.peg-quota-context h2 { margin: 0; color: var(--ink); font-size: 17px; font-weight: 700; }
.peg-quota-context > p:last-child { margin: 0; color: var(--muted); font-size: 11px; line-height: 1.5; }

.peg-person-card {
  display: flex; align-items: center; gap: 14px; flex-wrap: wrap;
  padding: 20px; border: 1px solid var(--border); border-radius: var(--radius-panel); background: var(--card);
}
.peg-person-identity { flex: 1 1 auto; min-width: 0; }
.peg-person-identity h2 { margin: 0 0 3px; color: var(--ink); font-size: 20px; font-weight: 700; }
.peg-person-identity p { margin: 0; color: var(--muted); font-size: 11px; }
.peg-person-identity p + p { margin-top: 2px; }
.peg-person-badges { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }

.peg-detail-metrics {
  display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px;
}
.peg-detail-metric {
  padding: 12px 14px; border: 1px solid var(--border); border-radius: var(--radius-panel); background: var(--card);
  display: grid; gap: 3px;
}
.peg-detail-metric-label { margin: 0; color: var(--muted); font-size: 10.5px; font-weight: 500; }
.peg-detail-metric-value { margin: 0; color: var(--ink); font-size: 22px; font-weight: 700; line-height: 1.15; font-variant-numeric: tabular-nums; }
.peg-detail-metric small { display: block; color: var(--muted); font-size: 10px; }

.peg-detail-grid {
  display: grid; grid-template-columns: minmax(0, 1fr) 360px; gap: 20px; align-items: start;
}
.peg-detail-main, .peg-detail-side { display: grid; gap: 16px; min-width: 0; }
.peg-panel {
  min-width: 0; padding: 20px;
  border: 1px solid var(--border); border-radius: var(--radius-panel); background: var(--card);
}
.peg-panel-heading { margin-bottom: 14px; }
.peg-panel-heading h3 { margin: 0 0 3px; color: var(--ink); font-size: 16px; font-weight: 650; }
.peg-panel-heading p { margin: 0; color: var(--muted); font-size: 11px; line-height: 1.5; }

.peg-hero {
  display: flex; align-items: center; gap: 24px; padding: 16px;
  border: 1px solid var(--border); border-radius: 10px; background: var(--canvas);
}
.peg-hero-available {
  flex: 0 0 112px; display: grid; justify-items: center;
  padding-right: 20px; border-right: 1px solid var(--border);
}
.peg-hero-available span { color: var(--muted); font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.06em; }
.peg-hero-available strong { color: var(--ink); font-size: 34px; line-height: 1.2; font-variant-numeric: tabular-nums; }
.peg-hero-available small { color: var(--muted); font-size: 10px; }
.peg-composition { flex: 1 1 auto; display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 10px; }
.peg-composition span { display: block; color: var(--muted); font-size: 10px; }
.peg-composition strong { display: block; margin-top: 2px; color: var(--ink); font-size: 14px; font-weight: 650; }
.peg-formula { margin: 10px 0 0; color: var(--muted); font-size: 10.5px; }

.peg-empty-state {
  display: flex; align-items: flex-start; gap: 12px; padding: 14px;
  border: 1px solid var(--warning-border); border-radius: var(--radius-control); background: var(--warning-bg);
}
.peg-empty-state strong { display: block; color: var(--ink); font-size: 12px; }
.peg-empty-state p { margin: 3px 0 0; color: var(--muted); font-size: 11px; line-height: 1.5; }

.peg-ledger-hint { display: none; margin: 0 0 8px; color: var(--muted); font-size: 10.5px; }
.peg-ledger-wrap { overflow-x: auto; -webkit-overflow-scrolling: touch; }
.peg-ledger { width: 100%; border-collapse: collapse; min-width: 620px; }
.peg-ledger th {
  padding: 0 10px 9px; border-bottom: 1px solid var(--border);
  color: var(--muted); font-size: 9.5px; font-weight: 700; letter-spacing: 0.06em;
  text-align: left; text-transform: uppercase;
}
.peg-ledger td {
  padding: 10px; border-bottom: 1px solid var(--divider);
  color: var(--text); font-size: 12px; vertical-align: top;
}
.peg-ledger tr:last-child td { border-bottom: 0; }
.peg-ledger th.peg-number, .peg-ledger td.peg-number { text-align: right; }
.peg-nowrap { white-space: nowrap; }
.peg-ledger strong { display: block; color: var(--ink); font-size: 12px; font-weight: 600; }
.peg-ledger small { display: block; margin-top: 2px; color: var(--muted); font-size: 11px; line-height: 1.45; }
.peg-delta { display: inline-flex; min-width: 36px; justify-content: flex-end; padding: 2px 6px; border-radius: var(--radius-control); font-weight: 650; }
.peg-reason { display: block; max-width: 260px; line-height: 1.45; }

.peg-leave-summary { display: grid; gap: 6px; justify-items: start; }
.peg-leave-summary strong { color: var(--ink); font-size: 13px; font-weight: 650; }
.peg-leave-summary p { margin: 0; color: var(--muted); font-size: 11px; }
.peg-leave-summary small { color: var(--muted); font-size: 10px; }

.peg-form-panel { position: sticky; top: 88px; scroll-margin-top: 88px; }
@media (min-width: 701px) {
  .peg-quota-focus .peg-detail-side .peg-form-panel { order: -1; }
}
.peg-form-highlight { border-color: var(--primary); box-shadow: 0 0 0 3px var(--primary-tint); }
.peg-form { display: grid; gap: 14px; }
.peg-field { display: grid; gap: 5px; }
.peg-field label { color: var(--ink); font-size: 11px; font-weight: 600; }
.peg-field input, .peg-field textarea {
  width: 100%; min-height: 44px; padding: 10px 12px;
  border: 1px solid var(--control-border); border-radius: var(--radius-control); background: var(--card);
  color: var(--text); font-size: 12px;
}
.peg-field textarea { resize: vertical; line-height: 1.5; }
.peg-field-hint { color: var(--muted); font-size: 10px; line-height: 1.4; }
.peg-optional { color: var(--muted); font-weight: 400; }

.peg-preview {
  display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px;
  padding: 12px; border: 1px solid var(--border); border-radius: var(--radius-control); background: var(--canvas);
}
.peg-preview span { display: block; color: var(--muted); font-size: 10px; }
.peg-preview strong { display: block; margin-top: 2px; color: var(--ink); font-size: 13px; font-weight: 650; }
.peg-preview-danger { border-color: var(--danger-border); background: var(--danger-bg); }
.peg-preview-danger strong { color: var(--danger-text); }

.peg-form-hint {
  display: flex; align-items: flex-start; gap: 6px; margin: 0;
  color: var(--muted); font-size: 10.5px; line-height: 1.45;
}
.peg-form-hint svg { flex: 0 0 auto; margin-top: 1px; }
.peg-form-hint-danger { color: var(--danger-text); }
.peg-submit { width: 100%; justify-content: center; }

/* Riwayat pengajuan cuti */
.peg-history-loading {
  display: flex; align-items: center; justify-content: center; gap: 10px;
  padding: 24px; color: var(--muted); font-size: 12px;
}
.peg-spinner {
  width: 18px; height: 18px; border: 2px solid var(--border);
  border-top-color: var(--primary); border-radius: 50%;
  animation: peg-spin 0.8s linear infinite;
}
@keyframes peg-spin { to { transform: rotate(360deg); } }

.peg-history-list { display: grid; gap: 8px; }
.peg-history-item {
  display: grid; grid-template-columns: 1fr auto;
  align-items: center; gap: 12px;
  padding: 12px 14px;
  border: 1px solid var(--border); border-radius: var(--radius-panel); background: var(--card);
  cursor: pointer; transition: border-color 120ms ease-out, background 120ms ease-out;
}
.peg-history-item:hover { border-color: var(--primary); background: var(--primary-tint); }
.peg-history-header { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.peg-history-header strong { color: var(--ink); font-size: 12px; font-weight: 650; }
.peg-history-meta { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 4px; }
.peg-history-meta span { display: flex; align-items: center; gap: 4px; color: var(--muted); font-size: 10.5px; }
.peg-history-meta svg { color: var(--muted); flex-shrink: 0; }
.peg-history-actions { display: flex; align-items: center; }
.peg-history-go { color: var(--muted); }

.peg-quota-panel .peg-table-panel { overflow-x: auto; }
.peg-quota-table { table-layout: fixed; min-width: 900px; }
.peg-quota-table th { padding: 16px 10px 12px; font-size: 9.5px; }
.peg-quota-table td { padding: 10px 10px; }
.peg-quota-table th:nth-child(1) { width: 200px; }
.peg-quota-table th:nth-child(2) { width: 110px; }
.peg-quota-table th:nth-child(3) { width: 130px; }
.peg-quota-table th:nth-child(4) { width: 80px; }
.peg-quota-table th:nth-child(5) { width: 80px; }
.peg-quota-table th:nth-child(6) { width: 72px; }
.peg-quota-table th:nth-child(7) { width: 78px; }
.peg-quota-table th:nth-child(8) { width: 78px; }
.peg-quota-table th:nth-child(9) { width: 130px; }
.peg-quota-table th:nth-child(10) { width: 108px; }
.peg-quota-table .peg-person { min-width: 0; }
.peg-quota-table .peg-person small { white-space: nowrap; }
.peg-category-cell { max-width: 128px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.peg-quota-panel .peg-year select { width: 140px; }

@media (max-width: 1200px) {
  .peg-metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .peg-table { min-width: 900px; }
  .peg-table-panel { overflow-x: auto; }
  .peg-detail-grid { grid-template-columns: minmax(0, 1fr); }
  .peg-form-panel { position: static; }
}
@media (max-width: 700px) {
  .peg-detail-metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .peg-metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .peg-search { flex: 1 1 200px; width: auto; }
  .peg-select, .peg-select select { flex: 1 1 100%; width: 100%; }
  .peg-table { display: none; }
  .peg-cards { display: grid; gap: 12px; padding: 12px; }
  .peg-detail-main, .peg-detail-side { display: contents; }
  .peg-ledger-hint { display: block; }
  .peg-balance-panel { order: 1; }
  .peg-ledger-panel { order: 2; }
  .peg-form-panel { order: 3; }
  .peg-detail-side > .peg-panel:first-child { order: 4; }
  .peg-detail-main > .peg-panel:last-child { order: 5; }
  .peg-admin-note { order: 6; }
  .peg-quota-focus .peg-form-panel { order: 0; }
  .peg-quota-focus .peg-balance-panel { order: 1; }
  .peg-quota-focus .peg-ledger-panel { order: 2; }
  .peg-quota-focus .peg-detail-side > .peg-panel:first-child { order: 3; }
  .peg-quota-focus .peg-detail-main > .peg-panel:last-child { order: 4; }
  .peg-quota-focus .peg-admin-note { order: 5; }
  .peg-pagination { flex-direction: column; align-items: flex-start; }
  .peg-hero { flex-direction: column; align-items: stretch; gap: 14px; }
  .peg-hero-available { padding-right: 0; padding-bottom: 12px; border-right: 0; border-bottom: 1px solid var(--border); }
  .peg-composition { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .peg-person-identity { flex-basis: calc(100% - 60px); }
  .peg-detail-heading { flex-wrap: wrap; }
  .peg-card-facts { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
</style>
