import express from 'express'
import multer from 'multer'
import pg from 'pg'
import { HttpError } from './cancellation.js'
import { runMigrations } from './migrate.js'
import { sortExpression, statusOrderSql } from './sorting.js'

// Audit S1/R1 (mem blokir alur kirim-ulang): driver pg mengubah kolom DATE
// menjadi objek Date pada tengah malam zona proses — di WIB, 14 Des menjadi
// "13 Des 17:00Z" di JSON sehingga frontend membaca mundur satu hari.
// Kolom DATE diteruskan apa adanya sebagai string "YYYY-MM-DD".
pg.types.setTypeParser(1082, (value) => value)
import { UploadValidationError } from './file-validation.js'
import { createShared } from './shared.js'
import { registerRequests } from './routes/requests.js'
import { registerDirectory } from './routes/directory.js'
import { registerRequestDetail } from './routes/request-detail.js'
import { registerRequestLifecycle } from './routes/request-lifecycle.js'
import { registerDocuments } from './routes/documents.js'
import { registerAuth } from './routes/auth.js'
import { registerEmployee } from './routes/employee.js'
import { registerReports, safeSpreadsheetText } from './routes/reports.js'
import { registerProfile } from './routes/profile.js'
import { registerSignature } from './routes/signature.js'
import { registerAdminMaster } from './routes/admin-master.js'
import { registerCalendar } from './routes/calendar.js'
import { registerCalendarWrite } from './routes/calendar-write.js'
import { registerAudit } from './routes/audit.js'
import { registerBalances } from './routes/balances.js'
import { registerNotifications } from './routes/notifications.js'
import { registerTeams } from './routes/teams.js'

const { Pool } = pg
const app = express()
const port = Number(process.env.PORT || 3001)
const host = process.env.HOST || '127.0.0.1'

// Di belakang nginx, IP asli pengguna datang dari X-Forwarded-For.
if (process.env.TRUST_PROXY) {
  const trustProxy = Number(process.env.TRUST_PROXY)
  app.set('trust proxy', Number.isFinite(trustProxy) && trustProxy > 0 ? trustProxy : process.env.TRUST_PROXY)
}

const driver = String(process.env.DB_CONNECTION || '').toLowerCase()
if (driver && !['pgsql', 'postgres', 'postgresql'].includes(driver)) {
  throw new Error('DB_CONNECTION harus menggunakan PostgreSQL (pgsql).')
}

const databaseConfig = process.env.DATABASE_URL
  ? { connectionString: process.env.DATABASE_URL }
  : {
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT || 5432),
      database: process.env.DB_DATABASE,
      user: process.env.DB_USERNAME,
      password: process.env.DB_PASSWORD,
    }

if (!databaseConfig.connectionString &&
    (!databaseConfig.host || !databaseConfig.database || !databaseConfig.user)) {
  throw new Error('Atur DATABASE_URL atau DB_HOST, DB_DATABASE, dan DB_USERNAME di file .env.')
}

const pool = new Pool(databaseConfig)
const { asyncRoute, attachmentFileLoader, balancePeriodYear, buildBalanceFilters, canReadRequest, clearSessionCookie, directoryScope, employmentCategories, getRequestContext, guardHeavyExport, guardUpload, hasRole, hasStaffRole, hash, loadBalanceLedger, loadDocumentData, loadUser, loginIpLimiter, loginUsernameLimiter, mapBalanceRow, normalizeRoleCodes, optionalId, parseDate, parseEmployeeInput, positiveId, publicUser, queueScope, replaceUserRoles, requestPattern, requireAdmin, requireAuth, requireCalendarAdmin, requireEmployee, roleCodes, safeStoragePath, sessionHours, setSessionCookie, settingValue, signatureImageLoader, syncEmployeeAssignment, transaction, unitScope, upload, visibleEmployeeWhere, writeAudit } = createShared(pool)
app.disable('x-powered-by')
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'SAMEORIGIN')
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin')
  next()
})
app.use((req, _res, next) => {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next()
  const requestHost = req.get('x-forwarded-host') || req.get('host')
  if (!requestHost) return next()
  const originHeader = req.get('origin')
  const refererHeader = req.get('referer')
  const candidate = originHeader || refererHeader
  if (!candidate) return next()
  try {
    const candidateHost = new URL(candidate).host
    if (candidateHost !== requestHost) {
      return next(new HttpError(403, 'Permintaan lintas-origin tidak diizinkan.'))
    }
  } catch {
    return next(new HttpError(403, 'Header asal permintaan tidak valid.'))
  }
  return next()
})
app.use(express.json({ limit: '1mb' }))


app.get('/api/health', asyncRoute(async (_req, res) => {
  await pool.query('SELECT 1')
  res.json({ ok: true })
}))

// Audit T1: throttle login per-IP dan per-IP+username (fixed window in-memory).

registerAuth(app, { pool, requireAuth, asyncRoute, positiveId, hash, setSessionCookie, clearSessionCookie, publicUser, loadUser, loginIpLimiter, loginUsernameLimiter, sessionHours })

registerNotifications(app, { pool, requireAuth, asyncRoute, positiveId })


registerEmployee(app, { pool, requireAuth, asyncRoute, requireEmployee, getRequestContext, balancePeriodYear, hasStaffRole, queueScope })

registerRequests(app, { pool, requireAuth, asyncRoute, positiveId, hasRole, queueScope, unitScope, visibleEmployeeWhere, requestPattern, getRequestContext, requireEmployee, transaction, writeAudit, guardUpload, upload, safeStoragePath, roleCodes })

registerDirectory(app, { pool, requireAuth, asyncRoute, positiveId, optionalId, requireAdmin, transaction, writeAudit, directoryScope, balancePeriodYear, mapBalanceRow, buildBalanceFilters, loadBalanceLedger, hasRole })
registerTeams(app, { pool, requireAuth, asyncRoute, requireAdmin, optionalId, positiveId, transaction, writeAudit })
registerBalances(app, { pool, requireAuth, asyncRoute, optionalId, positiveId, requireAdmin, transaction, writeAudit, balancePeriodYear, mapBalanceRow, buildBalanceFilters, loadBalanceLedger, employmentCategories })

registerAdminMaster(app, { pool, requireAuth, asyncRoute, positiveId, optionalId, requireAdmin, transaction, writeAudit, normalizeRoleCodes, replaceUserRoles, syncEmployeeAssignment, parseEmployeeInput })

registerRequestDetail(app, { pool, requireAuth, asyncRoute, positiveId, requireEmployee, canReadRequest, safeStoragePath, hasRole, hash })

registerSignature(app, { pool, requireAuth, asyncRoute, guardUpload, transaction, safeStoragePath })

registerRequestLifecycle(app, { pool, requireAuth, asyncRoute, positiveId, optionalId, requireAdmin, hasRole, transaction, writeAudit, parseDate, canReadRequest, hash })

registerCalendar(app, { pool, requireAuth, asyncRoute, positiveId, optionalId, requireAdmin, requireCalendarAdmin, transaction, writeAudit, parseDate })

registerAudit(app, { pool, requireAuth, asyncRoute, optionalId, requireAdmin, safeSpreadsheetText })


registerProfile(app, { pool, requireAuth, asyncRoute, guardUpload, upload, safeStoragePath })

registerDocuments(app, { pool, requireAuth, asyncRoute, positiveId, optionalId, requireAdmin, transaction, writeAudit, guardHeavyExport, canReadRequest, loadDocumentData, settingValue, signatureImageLoader, attachmentFileLoader, safeStoragePath, hash })

registerReports(app, { pool, requireAuth, asyncRoute, positiveId, optionalId, requireAdmin, requireCalendarAdmin, transaction, writeAudit, parseDate, guardHeavyExport, guardUpload, upload, sortExpression, statusOrderSql })

registerCalendarWrite(app, { pool, requireAuth, asyncRoute, positiveId, optionalId, requireCalendarAdmin, transaction, writeAudit, parseDate, guardUpload, upload })
app.use((error, _req, res, _next) => {
  if (error instanceof multer.MulterError) {
    const message = error.code === 'LIMIT_FILE_SIZE'
      ? 'Ukuran lampiran maksimal 10 MB per file.'
      : 'Lampiran melebihi batas jumlah file.'
    res.status(400).json({ error: message })
    return
  }
  if (error instanceof UploadValidationError) {
    res.status(error.status).json({ error: error.message })
    return
  }
  if (error?.type === 'entity.too.large') {
    res.status(413).json({ error: 'Ukuran permintaan terlalu besar.' })
    return
  }
  if (Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599) {
    res.status(error.status).json({ error: error.message, ...(error.details ? { details: error.details } : {}) })
    return
  }
  if (error instanceof HttpError) {
    res.status(error.status).json({ error: error.message, ...(error.details ? { details: error.details } : {}) })
    return
  }
  if (error?.code === '23505') {
    const messages = {
      uq_users_username_lower: 'Username sudah digunakan.',
      uq_users_email_lower: 'Email akun sudah digunakan.',
      uq_employees_nip: 'NIP sudah terdaftar.',
      uq_employees_nik: 'NIK sudah terdaftar.',
      uq_employees_user: 'Pegawai sudah terhubung ke akun lain.',
      uq_work_calendar_dates_active: 'Tanggal dengan jenis dan cakupan yang sama sudah aktif.',
    }
    res.status(409).json({
      error: messages[error.constraint] || 'Data akun atau pegawai sudah terdaftar.',
    })
    return
  }
  if (error?.code === '23P01') {
    res.status(409).json({ error: 'Data bertabrakan dengan pengajuan atau transaksi lain.' })
    return
  }
  if (error?.code === '23514' || error?.code === '23503') {
    res.status(400).json({ error: 'Data tidak memenuhi aturan pengajuan cuti.' })
    return
  }
  console.error('API error:', error)
  res.status(500).json({ error: 'Terjadi kesalahan saat memproses permintaan.' })
})

// Jalankan migration sebelum menerima request, lalu mulai server setelah seluruh route & error handler siap.
;(async () => {
  try {
    await runMigrations(pool)
    app.listen(port, host, () => {
      console.log(`Cuti API berjalan di http://${host}:${port}`)
    })
  } catch (error) {
    console.error('Gagal menjalankan migration:', error)
    process.exit(1)
  }
})()
