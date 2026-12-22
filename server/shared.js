import crypto from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import multer from 'multer'
import { HttpError } from './cancellation.js'
import { DOCUMENT_TEMPLATE_VERSION } from './document-pdf.js'
import { createFixedWindowLimiter, createConcurrencyLimiter } from './rate-limit.js'

// Helper bersama server (auth, sesi, scope, konteks pengajuan, saldo, dokumen).
// Dipindah verbatim dari index.js; index.js tetap composition root yang memasok pool.
export function createShared(pool) {
  const cookieName = 'cuti_session'
  const sessionHours = 12
  const maxAttachmentBytes = 10 * 1024 * 1024
  const employmentCategories = ['PNS_TU', 'PNS', 'PPPK_PPNPN_TU', 'PPPK_PPNPN', 'KONTRAK']
  const contractProfessions = ['PENGEMUDI', 'PETUGAS_KEBERSIHAN', 'PETUGAS_KEAMANAN']
  const validRoleCodes = ['ADMIN', 'EMPLOYEE', 'HR_ANALYST', 'KASUBAG', 'KEPSTA', 'PPK']
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxAttachmentBytes, files: 5 },
  })
  const root = path.dirname(fileURLToPath(import.meta.url))
  const storageRoot = path.resolve(process.env.STORAGE_DIR || path.join(root, 'storage'))

  // Pastikan storage_key tidak bisa keluar dari storageRoot (path traversal).
  function safeStoragePath(storageKey) {
    const resolved = path.resolve(storageRoot, String(storageKey || ''))
    if (resolved !== storageRoot && !resolved.startsWith(storageRoot + path.sep)) {
      throw new HttpError(400, 'Lokasi berkas tidak valid.')
    }
    return resolved
  }

  function hash(value) {
    return crypto.createHash('sha256').update(value).digest('hex')
  }

  function parseCookies(header = '') {
    return Object.fromEntries(
      header
        .split(';')
        .map((part) => part.trim().split(/=(.*)/s).slice(0, 2))
        .filter(([name, value]) => name && value !== undefined)
        .map(([name, value]) => [name, decodeURIComponent(value)]),
    )
  }

  function setSessionCookie(res, token) {
    const secure = process.env.NODE_ENV === 'production' ? '; Secure' : ''
    res.setHeader(
      'Set-Cookie',
      `${cookieName}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${sessionHours * 3600}${secure}`,
    )
  }

  function clearSessionCookie(res) {
    const secure = process.env.NODE_ENV === 'production' ? '; Secure' : ''
    res.setHeader('Set-Cookie', `${cookieName}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`)
  }

  async function transaction(callback) {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const result = await callback(client)
      await client.query('COMMIT')
      return result
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }

  function asyncRoute(handler) {
    return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next)
  }

  function roleCodes(user) {
    return user.roles.map((role) => role.code)
  }

  function hasRole(user, role) {
    return roleCodes(user).includes(role)
  }

  function hasStaffRole(user) {
    return ['ADMIN', 'HR_ANALYST', 'KASUBAG', 'KEPSTA', 'PPK'].some((role) => hasRole(user, role))
  }

  function requireAdmin(user) {
    if (!hasRole(user, 'ADMIN')) throw new HttpError(403, 'Aksi ini hanya tersedia untuk Admin.')
  }

  function requireCalendarAdmin(user) {
    if (!hasRole(user, 'ADMIN') && !hasRole(user, 'HR_ANALYST')) throw new HttpError(403, 'Hanya Admin atau SDM yang dapat mengelola kalender kerja.')
  }

  function positiveId(value, label) {
    const id = Number(value)
    if (!Number.isSafeInteger(id) || id < 1) throw new HttpError(400, `${label} tidak valid.`)
    return id
  }

  function optionalId(value, label) {
    if (value === '' || value === null || value === undefined) return null
    return positiveId(value, label)
  }

  async function writeAudit(client, req, action, entityType, entityId, beforeValues, afterValues) {
    const staffRole = ['ADMIN', 'HR_ANALYST', 'KASUBAG', 'KEPSTA', 'PPK']
      .find((code) => hasRole(req.user, code)) || 'EMPLOYEE'
    const reason = afterValues?.reason || beforeValues?.reason || null
    await client.query(
      `INSERT INTO cuti.audit_logs (
         actor_user_id, actor_name, actor_role_code, action, entity_type, entity_id,
         before_values, after_values, reason, ip_address, user_agent
       ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10::inet,$11)`,
      [
        req.user.id,
        req.user.fullName,
        staffRole,
        action,
        entityType,
        entityId,
        beforeValues ? JSON.stringify(beforeValues) : null,
        afterValues ? JSON.stringify(afterValues) : null,
        reason,
        req.ip || null,
        req.get('user-agent') || null,
      ],
    )
  }

  function normalizeRoleCodes(value, employeeId) {
    if (!Array.isArray(value)) throw new HttpError(400, 'Pilih minimal satu role untuk akun.')
    const roles = [...new Set(value.map((role) => String(role || '').trim()).filter(Boolean))]
    if (roles.some((role) => !validRoleCodes.includes(role))) {
      throw new HttpError(400, 'Role akun tidak valid.')
    }
    if (employeeId && !roles.includes('EMPLOYEE')) roles.push('EMPLOYEE')
    if (!employeeId && roles.includes('EMPLOYEE')) {
      throw new HttpError(400, 'Role Pegawai/PIC memerlukan data pegawai yang terhubung.')
    }
    if (!roles.length) throw new HttpError(400, 'Pilih minimal satu role untuk akun.')
    return roles
  }

  async function replaceUserRoles(client, userId, roles, unitId, grantedBy) {
    await client.query(
      `UPDATE cuti.user_roles SET revoked_at = now()
       WHERE user_id = $1 AND revoked_at IS NULL`,
      [userId],
    )
    for (const [index, code] of roles.entries()) {
      await client.query(
        `INSERT INTO cuti.user_roles (
           user_id, role_id, organizational_unit_id, is_primary, granted_by
         )
         SELECT $1, r.id, $3, $4, $5
         FROM cuti.roles r
         WHERE r.code = $2`,
        [userId, code, code === 'KASUBAG' ? unitId : null, index === 0, grantedBy],
      )
    }
  }

  async function syncEmployeeAssignment(client, employee) {
    const currentResult = await client.query(
      `SELECT id, organizational_unit_id, position_id, profession, effective_from::text
       FROM cuti.employee_assignments
       WHERE employee_id = $1 AND effective_to IS NULL
       FOR UPDATE`,
      [employee.id],
    )
    const current = currentResult.rows[0]
    if (current &&
        String(current.organizational_unit_id) === String(employee.unitId) &&
        String(current.position_id || '') === String(employee.positionId || '') &&
        String(current.profession || '') === String(employee.profession || '')) return

    const todayResult = await client.query(`SELECT current_date::text AS today`)
    const today = todayResult.rows[0].today
    if (current && current.effective_from >= today) {
      await client.query(
        `UPDATE cuti.employee_assignments
         SET organizational_unit_id = $2, position_id = $3, profession = $4
         WHERE id = $1`,
        [current.id, employee.unitId, employee.positionId, employee.profession],
      )
      return
    }
    if (current) {
      await client.query(
        `UPDATE cuti.employee_assignments
         SET effective_to = current_date - 1
         WHERE id = $1`,
        [current.id],
      )
    }
    await client.query(
      `INSERT INTO cuti.employee_assignments (
         employee_id, organizational_unit_id, position_id, profession,
         effective_from, created_by
       ) VALUES ($1,$2,$3,$4,GREATEST($5::date,current_date),$6)`,
      [
        employee.id,
        employee.unitId,
        employee.positionId,
        employee.profession,
        employee.joinDate,
        employee.actorId,
      ],
    )
  }

  async function parseEmployeeInput(client, body) {
    const fullName = String(body?.fullName || '').trim()
    const category = String(body?.category || '')
    const nip = String(body?.nip || '').trim()
    const nik = String(body?.nik || '').trim()
    const profession = category === 'KONTRAK' ? String(body?.profession || '') : null
    const joinDate = String(body?.joinDate || '')
    const status = String(body?.status || 'ACTIVE')
    const email = String(body?.email || '').trim() || null
    const phone = String(body?.phone || '').trim() || null
    const address = String(body?.address || '').trim() || null
    if (fullName.length < 3 || fullName.length > 150) {
      throw new HttpError(400, 'Nama lengkap harus berisi 3 sampai 150 karakter.')
    }
    if (!employmentCategories.includes(category)) throw new HttpError(400, 'Kategori pegawai tidak valid.')
    if (category === 'KONTRAK') {
      if (!/^[0-9]{16}$/.test(nik)) throw new HttpError(400, 'NIK Kontrak harus berisi 16 angka.')
      if (!contractProfessions.includes(profession)) throw new HttpError(400, 'Pilih profesi pegawai Kontrak.')
    } else if (!/^[0-9]{8,18}$/.test(nip)) {
      throw new HttpError(400, 'NIP harus berisi 8 sampai 18 angka.')
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(joinDate)) throw new HttpError(400, 'Tanggal mulai kerja wajib diisi.')
    parseDate(joinDate)
    if (!['ACTIVE', 'INACTIVE'].includes(status)) throw new HttpError(400, 'Status pegawai tidak valid.')
    if (email && (email.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))) {
      throw new HttpError(400, 'Format atau panjang email tidak valid.')
    }
    if (phone && !/^[0-9+]{8,20}$/.test(phone)) throw new HttpError(400, 'Nomor telepon harus berisi 8 sampai 20 angka atau tanda +.')

    let unitId
    if (category === 'KONTRAK') {
      const unit = await client.query(
        `SELECT id FROM cuti.organizational_units
         WHERE code = 'UMUM' AND is_active AND deleted_at IS NULL`,
      )
      if (!unit.rowCount) throw new HttpError(409, 'Unit Umum belum tersedia untuk pegawai Kontrak.')
      unitId = unit.rows[0].id
    } else {
      unitId = positiveId(body?.unitId, 'Unit kerja')
    }
    const unitResult = await client.query(
      `SELECT id FROM cuti.organizational_units
       WHERE id = $1 AND is_active AND deleted_at IS NULL`,
      [unitId],
    )
    if (!unitResult.rowCount) throw new HttpError(400, 'Pilih unit kerja yang aktif.')

    const positionId = optionalId(body?.positionId, 'Jabatan')
    if (positionId) {
      const positionResult = await client.query(
        `SELECT id FROM cuti.positions
         WHERE id = $1 AND is_active AND deleted_at IS NULL`,
        [positionId],
      )
      if (!positionResult.rowCount) throw new HttpError(400, 'Pilih jabatan yang aktif.')
    }

    return {
      fullName,
      category,
      nip: category === 'KONTRAK' ? null : nip,
      nik: category === 'KONTRAK' ? nik : null,
      profession,
      unitId,
      positionId,
      joinDate,
      status,
      email,
      phone,
      address,
    }
  }

  function publicUser(user) {
    return {
      id: user.id,
      username: user.username,
      fullName: user.fullName,
      roles: user.roles,
      employee: user.employee
        ? {
            id: user.employee.id,
            category: user.employee.employment_category,
            unitName: user.employee.unit_name,
            positionName: user.employee.position_name,
          }
        : null,
      hasSignature: user.hasSignature,
    }
  }

  async function loadUser(userId) {
    const [userResult, rolesResult, employeeResult, signatureResult] = await Promise.all([
      pool.query(
        `SELECT id, username, full_name
         FROM cuti.users
         WHERE id = $1 AND is_active AND deactivated_at IS NULL`,
        [userId],
      ),
      pool.query(
        `SELECT r.code, ur.organizational_unit_id AS "unitId"
         FROM cuti.user_roles ur
         JOIN cuti.roles r ON r.id = ur.role_id
         WHERE ur.user_id = $1 AND ur.revoked_at IS NULL
         ORDER BY ur.is_primary DESC, r.code`,
        [userId],
      ),
      pool.query(
        `SELECT e.id, e.employment_category, e.employment_status,
                e.nip, e.nik, e.full_name, e.organizational_unit_id,
                a.unit_name, a.position_name
         FROM cuti.employees e
         LEFT JOIN cuti.v_employee_current_assignment a ON a.employee_id = e.id
         WHERE e.user_id = $1 AND e.deleted_at IS NULL`,
        [userId],
      ),
      pool.query(
        `SELECT EXISTS (
           SELECT 1 FROM cuti.user_signatures
           WHERE user_id = $1 AND is_active
         ) AS active`,
        [userId],
      ),
    ])
    const row = userResult.rows[0]
    if (!row) return null
    return {
      id: row.id,
      username: row.username,
      fullName: row.full_name,
      roles: rolesResult.rows.map((role) => ({ code: role.code, unitId: role.unitId })),
      employee: employeeResult.rows[0] || null,
      hasSignature: signatureResult.rows[0].active,
    }
  }

  const requireAuth = asyncRoute(async (req, res, next) => {
    const token = parseCookies(req.headers.cookie)[cookieName]
    if (!token) throw new HttpError(401, 'Sesi berakhir. Silakan masuk kembali.')

    const session = await pool.query(
      `SELECT user_id
       FROM cuti.user_sessions
       WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()`,
      [hash(token)],
    )
    if (!session.rowCount) throw new HttpError(401, 'Sesi berakhir. Silakan masuk kembali.')

    const user = await loadUser(session.rows[0].user_id)
    if (!user) throw new HttpError(401, 'Akun tidak aktif.')
    req.user = user
    req.sessionHash = hash(token)
    await pool.query(
      `UPDATE cuti.user_sessions SET last_seen_at = now()
       WHERE token_hash = $1`,
      [req.sessionHash],
    )
    next()
  })

  function requireEmployee(user) {
    if (!user.employee || user.employee.employment_status !== 'ACTIVE') {
      throw new HttpError(403, 'Akun ini tidak terhubung dengan pegawai aktif.')
    }
  }

  function unitScope(user) {
    return user.roles.find((role) => role.code === 'KASUBAG')?.unitId
  }

  function directoryScope(user, unitColumn = 'd.organizational_unit_id', categoryColumn = 'd.employment_category') {
    if (hasRole(user, 'ADMIN') || hasRole(user, 'HR_ANALYST') || hasRole(user, 'KEPSTA')) {
      return { sql: 'TRUE', values: [] }
    }
    if (hasRole(user, 'PPK')) return { sql: `${categoryColumn} = 'KONTRAK'`, values: [] }
    if (hasRole(user, 'KASUBAG')) {
      const unitId = unitScope(user)
      if (!unitId) throw new HttpError(403, 'Lingkup unit Kasubag belum diatur.')
      return {
        sql: `${unitColumn} IN (
          WITH RECURSIVE unit_tree AS (
            SELECT id FROM cuti.organizational_units WHERE id = $1
            UNION ALL
            SELECT child.id
            FROM cuti.organizational_units child
            JOIN unit_tree parent ON child.parent_id = parent.id
          )
          SELECT id FROM unit_tree
        )`,
        values: [unitId],
      }
    }
    throw new HttpError(403, 'Akses direktori pegawai tidak diizinkan.')
  }

  function queueScope(user, alias = 'q') {
    const roles = roleCodes(user).filter((role) =>
      ['ADMIN', 'HR_ANALYST', 'KASUBAG', 'KEPSTA', 'PPK'].includes(role),
    )
    if (!roles.length) throw new HttpError(403, 'Akun ini tidak memiliki antrean petugas.')
    const values = [roles]
    const clauses = [`${alias}.role_code = ANY($1::varchar[])`]
    const placeholder = (value) => {
      values.push(value)
      return `$${values.length}`
    }
    if (hasRole(user, 'KASUBAG')) {
      const id = unitScope(user)
      if (!id) throw new HttpError(403, 'Lingkup unit Kasubag belum diatur.')
      const param = placeholder(id)
      clauses.push(
        `${alias}.employee_unit_id IN (
          WITH RECURSIVE unit_tree AS (
            SELECT id FROM cuti.organizational_units WHERE id = ${param}
            UNION ALL
            SELECT child.id
            FROM cuti.organizational_units child
            JOIN unit_tree parent ON child.parent_id = parent.id
          )
          SELECT id FROM unit_tree
        )`,
      )
    }
    if (hasRole(user, 'PPK')) clauses.push(`${alias}.employee_category = 'KONTRAK'`)
    if (hasRole(user, 'KEPSTA')) clauses.push(`${alias}.employee_category <> 'KONTRAK'`)
    clauses.push(`(${alias}.assignee_user_id IS NULL OR ${alias}.assignee_user_id = ${placeholder(user.id)})`)
    return { sql: clauses.join(' AND '), values, roles }
  }

  function parseDate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) {
      throw new HttpError(400, 'Tanggal mulai tidak valid.')
    }
    const date = new Date(`${value}T00:00:00Z`)
    if (Number.isNaN(date.valueOf()) || date.toISOString().slice(0, 10) !== value) {
      throw new HttpError(400, 'Tanggal mulai tidak valid.')
    }
    return date
  }

  function dateString(date) {
    return date.toISOString().slice(0, 10)
  }

  function addDays(date, count) {
    const next = new Date(date)
    next.setUTCDate(next.getUTCDate() + count)
    return next
  }

  async function getRequestContext(client, user, leaveTypeCode, startDate, workingDays) {
    requireEmployee(user)
    if (!Number.isInteger(workingDays) || workingDays < 1 || workingDays > 365) {
      throw new HttpError(400, 'Jumlah hari kerja harus berupa bilangan bulat positif.')
    }

    const employee = await client.query(
      `SELECT e.*, a.unit_name, a.position_name
       FROM cuti.employees e
       LEFT JOIN cuti.v_employee_current_assignment a ON a.employee_id = e.id
       WHERE e.id = $1 AND e.employment_status = 'ACTIVE' AND e.deleted_at IS NULL`,
      [user.employee.id],
    )
    const person = employee.rows[0]
    const start = parseDate(startDate)
    const date = dateString(start)
    const typeResult = await client.query(
      `SELECT lt.id, lt.code, lt.name, lt.deducts_annual_balance,
              lp.id AS policy_id, lp.min_days, lp.max_days, lp.requires_attachment,
              lp.attachment_min_count, lp.advance_notice_days, lp.is_allowed
       FROM cuti.leave_types lt
       JOIN cuti.leave_policies lp ON lp.leave_type_id = lt.id
       WHERE lt.code = $1 AND lt.is_active
         AND lp.employee_category = $2 AND lp.is_allowed
         AND lp.effective_from <= $3
         AND (lp.effective_to IS NULL OR lp.effective_to >= $3)
       ORDER BY lp.effective_from DESC
       LIMIT 1`,
      [leaveTypeCode, person.employment_category, date],
    )
    const type = typeResult.rows[0]
    if (!type) throw new HttpError(400, 'Jenis cuti tidak tersedia untuk kategori pegawai ini.')
    if (workingDays < type.min_days || (type.max_days && workingDays > type.max_days)) {
      throw new HttpError(400, `Durasi harus antara ${type.min_days} dan ${type.max_days} hari kerja.`)
    }

    const routeResult = await client.query(
      `SELECT ar.id, ar.code
       FROM cuti.approval_route_categories arc
       JOIN cuti.approval_routes ar ON ar.id = arc.route_id AND ar.is_active
       WHERE arc.employee_category = $1`,
      [person.employment_category],
    )
    const route = routeResult.rows[0]
    if (!route) throw new HttpError(409, 'Rute persetujuan untuk kategori pegawai belum diatur.')

    const calendarResult = await client.query(
      `SELECT id, effective_from, effective_to
       FROM cuti.work_calendar_versions
       WHERE status = 'ACTIVE' AND effective_from <= $1
         AND (effective_to IS NULL OR effective_to >= $1)
       ORDER BY effective_from DESC
       LIMIT 1`,
      [date],
    )
    const calendar = calendarResult.rows[0]
    if (!calendar) throw new HttpError(409, 'Kalender kerja aktif tidak mencakup tanggal tersebut.')

    const calendarDates = await client.query(
      `SELECT d.id, d.calendar_date::text, d.date_type, d.title, c.behavior, c.name AS category_name
       FROM cuti.work_calendar_dates d
       JOIN cuti.calendar_date_categories c ON c.code = d.date_type
       WHERE d.calendar_version_id = $1 AND d.is_active
         AND d.calendar_date BETWEEN $2::date AND ($2::date + 365)
         AND (d.scope_type = 'ALL' OR d.organizational_unit_id = $3)
       ORDER BY d.calendar_date,
                (c.behavior = 'BLOCK'),
                (d.scope_type = 'UNIT')`,
      [calendar.id, date, person.organizational_unit_id],
    )
    const specialDates = new Map(calendarDates.rows.map((row) => [row.calendar_date, row]))
    const days = []
    let counted = 0
    let cursor = start
    for (let index = 1; counted < workingDays && index <= 366; index += 1) {
      const current = dateString(cursor)
      if (calendar.effective_to && current > dateString(new Date(calendar.effective_to))) {
        throw new HttpError(409, 'Tanggal cuti melewati batas kalender aktif.')
      }
      const weekday = cursor.getUTCDay()
      const special = specialDates.get(current)
      const behavior = special?.behavior || 'WORKING'
      // INFO hanya penanda: tidak memblokir dan tidak dilewati.
      const blocking = behavior === 'BLOCK'
      const skipped = behavior === 'SKIP'
      if (index === 1 && (weekday === 0 || weekday === 6 || blocking || skipped)) {
        const label = blocking
          ? `Tanggal ${current} termasuk tanggal larangan: ${special.title}.`
          : 'Tanggal mulai harus merupakan hari kerja.'
        throw new HttpError(409, label, blocking ? {
          type: 'LEAVE_BLACKOUT',
          date: current,
          title: special.title,
          dayIndex: index,
          workingDays,
        } : null)
      }
      if (weekday === 0 || weekday === 6) {
        days.push({ date: current, dayIndex: index, dayClass: 'WEEKEND', counted: false, calendarDateId: null, note: null })
      } else if (blocking) {
        throw new HttpError(409, `Tanggal ${current} termasuk tanggal larangan: ${special.title}.`, {
          type: 'LEAVE_BLACKOUT',
          date: current,
          title: special.title,
          dayIndex: index,
          workingDays,
        })
      } else if (skipped) {
        days.push({ date: current, dayIndex: index, dayClass: 'HOLIDAY', counted: false, calendarDateId: special.id, note: special.title })
      } else if (behavior === 'INFO') {
        // Snapshot perilaku ke pengajuan: INFO tetap dihitung sebagai hari kerja,
        // tetapi menyimpan penanda (note + calendarDateId) untuk keperluan audit.
        days.push({ date: current, dayIndex: index, dayClass: 'WORKING', counted: true, calendarDateId: special.id, note: special.title })
        counted += 1
      } else {
        counted += 1
        days.push({ date: current, dayIndex: index, dayClass: 'WORKING', counted: true, calendarDateId: null, note: null })
      }
      cursor = addDays(cursor, 1)
    }
    if (counted !== workingDays) throw new HttpError(409, 'Tanggal selesai tidak dapat dihitung pada kalender aktif.')

    const endDate = days.at(-1).date
    const balanceYear = Number(date.slice(0, 4))
    let balance = null
    if (type.deducts_annual_balance) {
      const balanceResult = await client.query(
        `SELECT id, allocated_days, adjustment_days, carry_over_days,
                used_days, reserved_days, available_days
         FROM cuti.leave_balances
         WHERE employee_id = $1 AND leave_type_id = $2 AND period_year = $3`,
        [person.id, type.id, balanceYear],
      )
      balance = balanceResult.rows[0] || null
    }

    return {
      employee: person,
      type,
      route,
      calendar,
      startDate: date,
      endDate,
      workingDays,
      days,
      balanceYear: type.deducts_annual_balance ? balanceYear : null,
      balance,
    }
  }

  async function requestPattern(client) {
    const result = await client.query(
      `SELECT value #>> '{}' AS pattern
       FROM cuti.system_settings
       WHERE key = 'document.request_number_pattern'`,
    )
    return result.rows[0]?.pattern || 'CUTI-{YYYY}-{SEQ}'
  }

  async function visibleEmployeeWhere(user, requestAlias = 'r', paramStart = 1) {
    if (hasRole(user, 'ADMIN') || hasRole(user, 'HR_ANALYST')) return { sql: 'TRUE', values: [] }
    if (hasRole(user, 'KEPSTA')) return { sql: `${requestAlias}.employee_category <> 'KONTRAK'`, values: [] }
    if (hasRole(user, 'PPK')) return { sql: `${requestAlias}.employee_category = 'KONTRAK'`, values: [] }
    if (hasRole(user, 'KASUBAG')) {
      const rawId = unitScope(user)
      if (!rawId) throw new HttpError(403, 'Lingkup unit Kasubag belum diatur.')
      const id = positiveId(rawId, 'Lingkup unit Kasubag')
      return {
        sql: `${requestAlias}.employee_unit_id IN (
          WITH RECURSIVE unit_tree AS (
            SELECT id FROM cuti.organizational_units WHERE id = $${paramStart}
            UNION ALL
            SELECT child.id FROM cuti.organizational_units child
            JOIN unit_tree parent ON child.parent_id = parent.id
          )
          SELECT id FROM unit_tree
        )`,
        values: [id],
      }
    }
    throw new HttpError(403, 'Akses pengajuan tidak diizinkan.')
  }

  async function canReadRequest(user, request) {
    if (user.employee && String(user.employee.id) === String(request.employee_id)) return true
    if (!(hasRole(user, 'ADMIN') || hasRole(user, 'HR_ANALYST') || hasRole(user, 'KASUBAG') ||
          hasRole(user, 'KEPSTA') || hasRole(user, 'PPK'))) return false
    const scope = await visibleEmployeeWhere(user, 'r', 2)
    const result = await pool.query(
      `SELECT ${scope.sql} AS allowed FROM cuti.leave_requests r WHERE r.id = $1`,
      [request.id, ...scope.values],
    )
    return result.rows[0]?.allowed === true
  }

  const loginIpLimiter = createFixedWindowLimiter({ limit: 20, windowMs: 10 * 60 * 1000 })
  const loginUsernameLimiter = createFixedWindowLimiter({ limit: 10, windowMs: 10 * 60 * 1000 })

  // Audit T8: unggahan multipart menahan sampai ~50 MB buffer di memori per
  // permintaan (multer memoryStorage). Batasi paralel + laju per-IP agar heap
  // tidak bisa digembungkan hingga OOM.
  const uploadConcurrency = createConcurrencyLimiter({ max: 4 })
  const uploadRateLimiter = createFixedWindowLimiter({ limit: 20, windowMs: 10 * 60 * 1000 })
  function guardUpload(req, res, next) {
    if (!uploadConcurrency.enter(res)) {
      res.status(503).json({ error: 'Server sedang sibuk memproses unggahan. Coba lagi sebentar.' })
      return
    }
    const check = uploadRateLimiter.take(`upload:${req.ip || 'unknown'}`)
    if (!check.allowed) {
      res.setHeader('Retry-After', String(check.retryAfterSeconds))
      res.status(429).json({ error: 'Terlalu banyak unggahan dari perangkat ini. Coba lagi nanti.' })
      return
    }
    next()
  }

  // Audit T8: pembuatan PDF/laporan memakan CPU dan membuffer hasil di memori.
  const heavyExportLimiter = createFixedWindowLimiter({ limit: 30, windowMs: 10 * 60 * 1000 })
  function guardHeavyExport(req, res, next) {
    const check = heavyExportLimiter.take(`heavy:${req.ip || 'unknown'}`)
    if (!check.allowed) {
      res.setHeader('Retry-After', String(check.retryAfterSeconds))
      res.status(429).json({ error: 'Terlalu banyak permintaan dokumen dari perangkat ini. Coba lagi nanti.' })
      return
    }
    next()
  }

  function balancePeriodYear(value) {
    const year = Number(value)
    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      throw new HttpError(400, 'Tahun periode tidak valid.')
    }
    return year
  }

  function mapBalanceRow(row) {
    return {
      employeeId: row.employee_id,
      fullName: row.full_name,
      identity: row.nip || row.nik || '',
      category: row.employment_category,
      employmentStatus: row.employment_status,
      unitId: row.unit_id,
      unitName: row.unit_name,
      positionName: row.position_name,
      balanceId: row.balance_id,
      periodYear: row.period_year,
      allocatedDays: row.allocated_days,
      adjustmentDays: row.adjustment_days,
      carryOverDays: row.carry_over_days,
      usedDays: row.used_days,
      reservedDays: row.reserved_days,
      availableDays: row.available_days,
      lastAdjustmentAt: row.last_adjustment_at,
    }
  }

  function buildBalanceFilters(query, add) {
    const conditions = ['e.deleted_at IS NULL']
    const search = String(query.q || '').trim()
    if (search) {
      const param = add(`%${search}%`)
      conditions.push(`(
        e.full_name ILIKE ${param}
        OR COALESCE(e.nip, '') ILIKE ${param}
        OR COALESCE(e.nik, '') ILIKE ${param}
      )`)
    }
    const category = String(query.category || '').trim()
    if (employmentCategories.includes(category)) {
      conditions.push(`e.employment_category = ${add(category)}`)
    }
    const unitId = optionalId(query.unitId, 'Unit kerja')
    if (unitId !== null) conditions.push(`a.organizational_unit_id = ${add(unitId)}`)
    const status = String(query.status || '').trim()
    if (['ACTIVE', 'INACTIVE'].includes(status)) {
      conditions.push(`e.employment_status = ${add(status)}`)
    }
    return conditions.join(' AND ')
  }

  async function loadBalanceLedger(balanceId) {
    const ledgerResult = await pool.query(
      `SELECT t.id, t.transaction_type, t.allocated_delta, t.carry_over_delta,
              t.adjustment_delta, t.used_delta, t.reserved_delta, t.available_delta,
              t.reason, t.occurred_at, t.metadata,
              u.full_name AS actor_name,
              r.request_number
       FROM cuti.leave_balance_transactions t
       LEFT JOIN cuti.users u ON u.id = t.created_by_user_id
       LEFT JOIN cuti.leave_requests r ON r.id = t.leave_request_id
       WHERE t.balance_id = $1
       ORDER BY t.occurred_at ASC, t.id ASC`,
      [balanceId],
    )
    let running = 0
    return ledgerResult.rows.map((row) => {
      running += Number(row.available_delta || 0)
      return {
        id: row.id,
        transactionType: row.transaction_type,
        allocatedDelta: row.allocated_delta,
        carryOverDelta: row.carry_over_delta,
        adjustmentDelta: row.adjustment_delta,
        usedDelta: row.used_delta,
        reservedDelta: row.reserved_delta,
        days: Number(row.available_delta || 0),
        reason: row.reason,
        occurredAt: row.occurred_at,
        actorName: row.actor_name,
        requestNumber: row.request_number,
        reference: row.metadata?.reference || null,
        availableBefore: row.metadata?.availableBefore ?? null,
        availableAfter: row.metadata?.availableAfter ?? null,
        balanceAfter: running,
      }
    }).reverse()
  }

  async function settingValue(client, key, fallback = '') {
    const result = await client.query(
      `SELECT value #>> '{}' AS value FROM cuti.system_settings WHERE key = $1`,
      [key],
    )
    return result.rows[0]?.value || fallback
  }

  async function loadDocumentData(client, requestId) {
    const requestResult = await client.query(
      `SELECT r.*, r.start_date::text AS start_date_text, r.end_date::text AS end_date_text,
              lt.code AS leave_type_code, lt.name AS leave_type_name
       FROM cuti.leave_requests r
       JOIN cuti.leave_types lt ON lt.id = r.leave_type_id
       WHERE r.id = $1`,
      [requestId],
    )
    const request = requestResult.rows[0]
    if (!request) throw new HttpError(404, 'Pengajuan tidak ditemukan.')
    const approvalsResult = await client.query(
      `SELECT action, decision, notes, actor_role_code, actor_name, created_at
       FROM cuti.leave_approvals WHERE leave_request_id = $1 ORDER BY created_at, id`,
      [requestId],
    )
    const signaturesResult = await client.query(
      `SELECT ds.signer_role_code, ds.signer_name, ds.signer_identity_number,
              ds.document_hash, ds.signature_hash, ds.signed_at, us.storage_key
       FROM cuti.document_signatures ds
       LEFT JOIN cuti.user_signatures us ON us.id = ds.user_signature_id
       WHERE ds.leave_request_id = $1
       ORDER BY ds.signed_at, ds.id`,
      [requestId],
    )
    const balancesResult = await client.query(
      `SELECT period_year, allocated_days, used_days, reserved_days, available_days
       FROM cuti.leave_balances
       WHERE employee_id = $1 AND leave_type_id = $2 AND period_year BETWEEN $3 AND $4
       ORDER BY period_year`,
      [request.employee_id, request.leave_type_id, Number(request.balance_period_year || 0) - 2, Number(request.balance_period_year || 0)],
    )
    const employeeSignatureResult = await client.query(
      `SELECT us.storage_key FROM cuti.user_signatures us
       WHERE us.user_id = (SELECT user_id FROM cuti.employees WHERE id = $1)
         AND us.is_active
       ORDER BY us.created_at DESC LIMIT 1`,
      [request.employee_id],
    )
    const attachmentsResult = await client.query(
      `SELECT id, storage_key, original_filename, detected_mime
       FROM cuti.leave_attachments
       WHERE leave_request_id = $1 AND deleted_at IS NULL
       ORDER BY uploaded_at, id`,
      [requestId],
    )
    return {
      request,
      approvals: approvalsResult.rows,
      signatures: signaturesResult.rows,
      balances: balancesResult.rows,
      employeeSignature: employeeSignatureResult.rows[0] || null,
      attachments: attachmentsResult.rows,
      sourceHash: hash(JSON.stringify({
        requestNumber: request.request_number,
        startDate: request.start_date,
        endDate: request.end_date,
        reason: request.reason,
        attachments: attachmentsResult.rows.map(row => row.id),
        templateVersion: DOCUMENT_TEMPLATE_VERSION,
      })),
    }
  }

  function signatureImageLoader(signature) {
    if (!signature?.storage_key) return null
    return readFile(safeStoragePath(signature.storage_key))
      .then(buf => {
        // Skip placeholder/tiny images (likely 1x1 pixel placeholders)
        if (buf.length < 200) return null
        return buf
      })
      .catch(() => null)
  }

  function attachmentFileLoader(attachment) {
    if (!attachment?.storage_key) return null
    return readFile(safeStoragePath(attachment.storage_key)).catch(() => null)
  }

  return { addDays, asyncRoute, attachmentFileLoader, balancePeriodYear, buildBalanceFilters, canReadRequest, clearSessionCookie, contractProfessions, cookieName, dateString, directoryScope, employmentCategories, getRequestContext, guardHeavyExport, guardUpload, hasRole, hasStaffRole, hash, heavyExportLimiter, loadBalanceLedger, loadDocumentData, loadUser, loginIpLimiter, loginUsernameLimiter, mapBalanceRow, maxAttachmentBytes, normalizeRoleCodes, optionalId, parseCookies, parseDate, parseEmployeeInput, positiveId, publicUser, queueScope, replaceUserRoles, requestPattern, requireAdmin, requireAuth, requireCalendarAdmin, requireEmployee, roleCodes, root, safeStoragePath, sessionHours, setSessionCookie, settingValue, signatureImageLoader, storageRoot, syncEmployeeAssignment, transaction, unitScope, upload, uploadConcurrency, uploadRateLimiter, validRoleCodes, visibleEmployeeWhere, writeAudit }
}
