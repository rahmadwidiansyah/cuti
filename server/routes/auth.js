import crypto from 'node:crypto'
import { HttpError } from '../cancellation.js'

// Route autentikasi: login, logout, dan profil sesi (/api/me). Dipindah verbatim dari index.js.
export function registerAuth(app, { pool, requireAuth, asyncRoute, positiveId, hash, setSessionCookie, clearSessionCookie, publicUser, loadUser, loginIpLimiter, loginUsernameLimiter, sessionHours }) {
  app.post('/api/auth/login', asyncRoute(async (req, res) => {
    const username = String(req.body?.username || '').trim()
    const password = String(req.body?.password || '')
    if (!username || !password) throw new HttpError(400, 'Isi nama pengguna dan kata sandi.')

    const ipKey = `ip:${req.ip || 'unknown'}`
    const ipCheck = loginIpLimiter.take(ipKey)
    if (!ipCheck.allowed) {
      res.setHeader('Retry-After', String(ipCheck.retryAfterSeconds))
      throw new HttpError(429, 'Terlalu banyak percobaan masuk dari perangkat ini. Coba lagi nanti.')
    }
    const usernameCheck = loginUsernameLimiter.take(`${ipKey}:user:${username.toLowerCase()}`)
    if (!usernameCheck.allowed) {
      res.setHeader('Retry-After', String(usernameCheck.retryAfterSeconds))
      throw new HttpError(429, 'Terlalu banyak percobaan masuk untuk akun ini. Coba lagi nanti.')
    }

    // Catat setiap percobaan ke login_attempts; kegagalan pencatatan tidak boleh menggagalkan login.
    const recordLoginAttempt = async (userId, isSuccess, failureReason) => {
      try {
        await pool.query(
          `INSERT INTO cuti.login_attempts
             (username_attempted, user_id, is_success, failure_reason, ip_address, user_agent)
           VALUES ($1, $2, $3, $4, $5::inet, $6)`,
          [username.slice(0, 254), userId, isSuccess, failureReason, req.ip || null, req.get('user-agent') || null],
        )
      } catch (_) { /* jejak audit login bersifat best-effort */ }
    }

    const result = await pool.query(
      `SELECT id, password_hash,
              (password_hash = crypt($1, password_hash)) AS password_ok,
              is_active, failed_login_count, locked_until,
              NOT EXISTS (
                SELECT 1 FROM cuti.employees e
                WHERE e.user_id = u.id AND e.deleted_at IS NULL
                  AND e.employment_status <> 'ACTIVE'
              ) AS employee_active
       FROM cuti.users u
       WHERE lower(u.username) = lower($2)`,
      [password, username],
    )
    const account = result.rows[0]
    if (!account || !account.is_active) {
      await recordLoginAttempt(account?.id || null, false, account ? 'ACCOUNT_INACTIVE' : 'USER_NOT_FOUND')
      throw new HttpError(401, 'Nama pengguna atau kata sandi tidak cocok.')
    }
    if (!account.employee_active) {
      await recordLoginAttempt(account.id, false, 'EMPLOYEE_INACTIVE')
      throw new HttpError(403, 'Akun pegawai nonaktif. Hubungi Admin.')
    }
    if (account.locked_until && new Date(account.locked_until) > new Date()) {
      await recordLoginAttempt(account.id, false, 'ACCOUNT_LOCKED')
      throw new HttpError(423, 'Akun terkunci sementara. Coba lagi setelah 15 menit.')
    }
    if (!account.password_ok) {
      // Kunci yang sudah kedaluwarsa memulai hitungan dari nol, bukan menumpuk
      // di atas hitungan lama (audit T1: satu gagalan setelah kedaluwarsa
      // tidak boleh langsung mengunci ulang akun).
      const lockExpired = account.locked_until && new Date(account.locked_until) <= new Date()
      const failures = (lockExpired ? 0 : Number(account.failed_login_count || 0)) + 1
      const lockedUntil = failures >= 5 ? new Date(Date.now() + 15 * 60 * 1000) : null
      await pool.query(
        `UPDATE cuti.users
         SET failed_login_count = $2, locked_until = $3, updated_at = now()
         WHERE id = $1`,
        [account.id, failures, lockedUntil],
      )
      await recordLoginAttempt(account.id, false, 'INVALID_PASSWORD')
      throw new HttpError(401, 'Nama pengguna atau kata sandi tidak cocok.')
    }

    const token = crypto.randomBytes(32).toString('hex')
    await pool.query(
      `UPDATE cuti.users
       SET failed_login_count = 0, locked_until = NULL, last_login_at = now(), updated_at = now()
       WHERE id = $1`,
      [account.id],
    )
    await pool.query(
      `INSERT INTO cuti.user_sessions (user_id, token_hash, ip_address, user_agent, expires_at)
       VALUES ($1, $2, $3::inet, $4, now() + make_interval(hours => $5))`,
      [account.id, hash(token), req.ip || null, req.get('user-agent') || null, sessionHours],
    )
    await recordLoginAttempt(account.id, true, null)
    setSessionCookie(res, token)
    res.json({ user: publicUser(await loadUser(account.id)) })
  }))

  app.post('/api/auth/logout', requireAuth, asyncRoute(async (req, res) => {
    await pool.query(
      `UPDATE cuti.user_sessions SET revoked_at = now()
       WHERE token_hash = $1 AND revoked_at IS NULL`,
      [req.sessionHash],
    )
    clearSessionCookie(res)
    res.json({ ok: true })
  }))

  app.get('/api/me', requireAuth, asyncRoute(async (req, res) => {
    res.json({ user: publicUser(req.user) })
  }))
}
