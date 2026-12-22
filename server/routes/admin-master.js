import { HttpError } from '../cancellation.js'

// Route admin data master: pegawai dan akun pengguna. Dipindah verbatim dari index.js.
export function registerAdminMaster(app, { pool, requireAuth, asyncRoute, positiveId, optionalId, requireAdmin, transaction, writeAudit, normalizeRoleCodes, replaceUserRoles, syncEmployeeAssignment, parseEmployeeInput }) {
  app.get('/api/admin/employees', requireAuth, asyncRoute(async (req, res) => {
    requireAdmin(req.user)
    const values = []
    const conditions = ['e.deleted_at IS NULL']
    const add = (value) => {
      values.push(value)
      return `$${values.length}`
    }
    const query = String(req.query.q || '').trim()
    const status = String(req.query.status || '')
    if (query) {
      const search = add(`%${query}%`)
      conditions.push(`(
        e.full_name ILIKE ${search} OR COALESCE(e.nip, '') ILIKE ${search}
        OR COALESCE(e.nik, '') ILIKE ${search} OR COALESCE(u.username, '') ILIKE ${search}
      )`)
    }
    if (status && ['ACTIVE', 'INACTIVE'].includes(status)) {
      conditions.push(`e.employment_status = ${add(status)}`)
    }
    const where = conditions.join(' AND ')
    const count = await pool.query(
      `SELECT count(*)::integer AS total,
              count(*) FILTER (WHERE e.employment_status = 'ACTIVE')::integer AS active
       FROM cuti.employees e
       LEFT JOIN cuti.users u ON u.id = e.user_id
       WHERE ${where}`,
      values,
    )
    const limit = Math.min(Math.max(Number(req.query.limit) || 25, 1), 50)
    const offset = Math.max(Number(req.query.offset) || 0, 0)
    const limitParam = add(limit)
    const offsetParam = add(offset)
    const [rows, units, positions] = await Promise.all([
      pool.query(
        `SELECT e.id, e.user_id, u.username, e.nip, e.nik, e.full_name,
                e.employment_category, e.profession, e.organizational_unit_id AS unit_id,
                COALESCE(a.unit_name, ou.name) AS unit_name,
                COALESCE(a.position_id, e.position_id) AS position_id,
                COALESCE(a.position_name, p.name) AS position_name,
                e.join_date, e.employment_status, e.email, e.phone, e.address
         FROM cuti.employees e
         LEFT JOIN cuti.users u ON u.id = e.user_id
         LEFT JOIN cuti.v_employee_current_assignment a ON a.employee_id = e.id
         LEFT JOIN cuti.organizational_units ou ON ou.id = e.organizational_unit_id
         LEFT JOIN cuti.positions p ON p.id = e.position_id
         WHERE ${where}
         ORDER BY e.full_name
         LIMIT ${limitParam} OFFSET ${offsetParam}`,
        values,
      ),
      pool.query(
        `SELECT id, code, name FROM cuti.organizational_units
         WHERE is_active AND deleted_at IS NULL ORDER BY name`,
      ),
      pool.query(
        `SELECT id, code, name FROM cuti.positions
         WHERE is_active AND deleted_at IS NULL ORDER BY name`,
      ),
    ])
    res.json({ items: rows.rows, summary: count.rows[0], units: units.rows, positions: positions.rows })
  }))

  app.post('/api/admin/employees', requireAuth, asyncRoute(async (req, res) => {
    requireAdmin(req.user)
    const created = await transaction(async (client) => {
      const employee = await parseEmployeeInput(client, req.body)
      const result = await client.query(
        `INSERT INTO cuti.employees (
           nip, nik, full_name, employment_category, profession, organizational_unit_id,
           position_id, join_date, employment_status, email, phone, address
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         RETURNING id`,
        [
          employee.nip, employee.nik, employee.fullName, employee.category, employee.profession,
          employee.unitId, employee.positionId, employee.joinDate, employee.status,
          employee.email, employee.phone, employee.address,
        ],
      )
      const id = result.rows[0].id
      await syncEmployeeAssignment(client, {
        id,
        ...employee,
        actorId: req.user.id,
      })
      await writeAudit(client, req, 'EMPLOYEE_CREATED', 'EMPLOYEE', id, null, {
        ...employee,
        id,
      })
      return id
    })
    res.status(201).json({ employeeId: created })
  }))

  app.put('/api/admin/employees/:id', requireAuth, asyncRoute(async (req, res) => {
    requireAdmin(req.user)
    const id = positiveId(req.params.id, 'ID pegawai')
    await transaction(async (client) => {
      const currentResult = await client.query(
        `SELECT * FROM cuti.employees
         WHERE id = $1 AND deleted_at IS NULL
         FOR UPDATE`,
        [id],
      )
      const current = currentResult.rows[0]
      if (!current) throw new HttpError(404, 'Data pegawai tidak ditemukan.')
      const employee = await parseEmployeeInput(client, req.body)
      await client.query(
        `UPDATE cuti.employees
         SET nip = $2, nik = $3, full_name = $4, employment_category = $5,
             profession = $6, organizational_unit_id = $7, position_id = $8,
             join_date = $9, employment_status = $10, email = $11, phone = $12,
             address = $13, deactivated_at = CASE WHEN $10 = 'INACTIVE' THEN COALESCE(deactivated_at, now()) ELSE NULL END,
             updated_at = now()
         WHERE id = $1`,
        [
          id, employee.nip, employee.nik, employee.fullName, employee.category,
          employee.profession, employee.unitId, employee.positionId, employee.joinDate,
          employee.status, employee.email, employee.phone, employee.address,
        ],
      )
      await syncEmployeeAssignment(client, {
        id,
        ...employee,
        actorId: req.user.id,
      })
      if (employee.status === 'INACTIVE' && current.user_id) {
        await client.query(
          `UPDATE cuti.users
           SET is_active = false, deactivated_at = COALESCE(deactivated_at, now()), updated_at = now()
           WHERE id = $1`,
          [current.user_id],
        )
        await client.query(
          `UPDATE cuti.user_sessions SET revoked_at = now()
           WHERE user_id = $1 AND revoked_at IS NULL`,
          [current.user_id],
        )
      }
      await writeAudit(client, req, 'EMPLOYEE_UPDATED', 'EMPLOYEE', id, current, {
        ...employee,
        id,
        user_id: current.user_id,
      })
    })
    res.json({ ok: true })
  }))

  app.get('/api/admin/accounts', requireAuth, asyncRoute(async (req, res) => {
    requireAdmin(req.user)
    const values = []
    let where = ''
    const query = String(req.query.q || '').trim()
    if (query) {
      values.push(`%${query}%`)
      where = `WHERE (
        u.username ILIKE $1 OR u.email ILIKE $1 OR u.full_name ILIKE $1
        OR COALESCE(e.full_name, '') ILIKE $1
      )`
    }
    const count = await pool.query(
      `SELECT count(*)::integer AS total FROM cuti.users u
       LEFT JOIN cuti.employees e ON e.user_id = u.id AND e.deleted_at IS NULL
       ${where}`,
      values,
    )
    const limit = Math.min(Math.max(Number(req.query.limit) || 25, 1), 50)
    const offset = Math.max(Number(req.query.offset) || 0, 0)
    values.push(limit, offset)
    const limitParam = `$${values.length - 1}`
    const offsetParam = `$${values.length}`
    const [rows, roles, employees, units] = await Promise.all([
      pool.query(
        `SELECT u.id, u.username, u.email, u.full_name, u.is_active,
                u.created_at, u.last_login_at, e.id AS employee_id,
                e.full_name AS employee_name, e.employment_category,
                e.employment_status,
                COALESCE((
                  SELECT jsonb_agg(jsonb_build_object(
                    'code', r.code, 'name', r.name,
                    'unitId', ur.organizational_unit_id, 'unitName', ou.name
                  ) ORDER BY ur.is_primary DESC, r.code)
                  FROM cuti.user_roles ur
                  JOIN cuti.roles r ON r.id = ur.role_id
                  LEFT JOIN cuti.organizational_units ou ON ou.id = ur.organizational_unit_id
                  WHERE ur.user_id = u.id AND ur.revoked_at IS NULL
                ), '[]'::jsonb) AS roles
         FROM cuti.users u
         LEFT JOIN cuti.employees e ON e.user_id = u.id AND e.deleted_at IS NULL
         ${where}
         ORDER BY u.full_name
         LIMIT ${limitParam} OFFSET ${offsetParam}`,
        values,
      ),
      pool.query(`SELECT code, name FROM cuti.roles ORDER BY name`),
      pool.query(
        `SELECT id, full_name, employment_category, employment_status, user_id
         FROM cuti.employees WHERE deleted_at IS NULL ORDER BY full_name`,
      ),
      pool.query(
        `SELECT id, code, name FROM cuti.organizational_units
         WHERE is_active AND deleted_at IS NULL ORDER BY name`,
      ),
    ])
    res.json({
      items: rows.rows,
      summary: count.rows[0],
      roles: roles.rows,
      employees: employees.rows,
      units: units.rows,
    })
  }))

  app.post('/api/admin/accounts', requireAuth, asyncRoute(async (req, res) => {
    requireAdmin(req.user)
    const username = String(req.body?.username || '').trim()
    const email = String(req.body?.email || '').trim()
    const fullName = String(req.body?.fullName || '').trim()
    const password = String(req.body?.password || '')
    const employeeId = optionalId(req.body?.employeeId, 'Data pegawai')
    const roles = normalizeRoleCodes(req.body?.roles, employeeId)
    const unitId = roles.includes('KASUBAG') ? positiveId(req.body?.unitId, 'Unit Kasubag') : null
    if (username.length < 3 || username.length > 60) throw new HttpError(400, 'Username harus berisi 3 sampai 60 karakter.')
    if (email.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      throw new HttpError(400, 'Format atau panjang email tidak valid.')
    }
    if (fullName.length < 3 || fullName.length > 150) throw new HttpError(400, 'Nama akun harus berisi 3 sampai 150 karakter.')
    if (password.length < 8) throw new HttpError(400, 'Kata sandi awal minimal 8 karakter.')
    const created = await transaction(async (client) => {
      const roleCheck = await client.query(
        `SELECT code FROM cuti.roles WHERE code = ANY($1::varchar[])`,
        [roles],
      )
      if (roleCheck.rowCount !== roles.length) throw new HttpError(400, 'Satu atau lebih role tidak tersedia.')
      if (unitId) {
        const unit = await client.query(
          `SELECT id FROM cuti.organizational_units
           WHERE id = $1 AND is_active AND deleted_at IS NULL`,
          [unitId],
        )
        if (!unit.rowCount) throw new HttpError(400, 'Pilih unit Kasubag yang aktif.')
      }
      if (employeeId) {
        const employee = await client.query(
          `SELECT id, employment_status, user_id FROM cuti.employees
           WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
          [employeeId],
        )
        if (!employee.rowCount) throw new HttpError(404, 'Data pegawai tidak ditemukan.')
        if (employee.rows[0].user_id) throw new HttpError(409, 'Pegawai sudah terhubung ke akun lain.')
        if (employee.rows[0].employment_status !== 'ACTIVE') throw new HttpError(409, 'Akun tidak dapat dihubungkan ke pegawai nonaktif.')
      }
      const result = await client.query(
        `INSERT INTO cuti.users (username, email, password_hash, full_name)
         VALUES ($1,$2,crypt($3, gen_salt('bf', 12)),$4)
         RETURNING id`,
        [username, email, password, fullName],
      )
      const userId = result.rows[0].id
      if (employeeId) {
        await client.query(`UPDATE cuti.employees SET user_id = $2, updated_at = now() WHERE id = $1`, [employeeId, userId])
      }
      await replaceUserRoles(client, userId, roles, unitId, req.user.id)
      await writeAudit(client, req, 'ACCOUNT_CREATED', 'USER', userId, null, {
        username,
        email,
        fullName,
        roles,
        employeeId,
      })
      return userId
    })
    res.status(201).json({ accountId: created })
  }))

  app.put('/api/admin/accounts/:id', requireAuth, asyncRoute(async (req, res) => {
    requireAdmin(req.user)
    const id = positiveId(req.params.id, 'ID akun')
    const username = String(req.body?.username || '').trim()
    const email = String(req.body?.email || '').trim()
    const fullName = String(req.body?.fullName || '').trim()
    const password = String(req.body?.password || '')
    const isActive = req.body?.isActive
    if (typeof isActive !== 'boolean') throw new HttpError(400, 'Status aktif akun tidak valid.')
    const employeeIdInput = req.body?.employeeId
    if (username.length < 3 || username.length > 60) throw new HttpError(400, 'Username harus berisi 3 sampai 60 karakter.')
    if (email.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      throw new HttpError(400, 'Format atau panjang email tidak valid.')
    }
    if (fullName.length < 3 || fullName.length > 150) throw new HttpError(400, 'Nama akun harus berisi 3 sampai 150 karakter.')
    if (password && password.length < 8) throw new HttpError(400, 'Kata sandi baru minimal 8 karakter.')

    await transaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(41002, 1)')
      const currentResult = await client.query(
        `SELECT * FROM cuti.users WHERE id = $1 FOR UPDATE`,
        [id],
      )
      const current = currentResult.rows[0]
      if (!current) throw new HttpError(404, 'Akun tidak ditemukan.')
      const currentRolesResult = await client.query(
        `SELECT r.code, ur.organizational_unit_id
         FROM cuti.user_roles ur JOIN cuti.roles r ON r.id = ur.role_id
         WHERE ur.user_id = $1 AND ur.revoked_at IS NULL
         ORDER BY ur.is_primary DESC, r.code`,
        [id],
      )
      const existingEmployeeResult = await client.query(
        `SELECT id FROM cuti.employees
         WHERE user_id = $1 AND deleted_at IS NULL`,
        [id],
      )
      const existingEmployeeId = existingEmployeeResult.rows[0]?.id || null
      const employeeId = employeeIdInput === undefined
        ? existingEmployeeId
        : optionalId(employeeIdInput, 'Data pegawai')
      const roles = normalizeRoleCodes(req.body?.roles, employeeId)
      const unitId = roles.includes('KASUBAG') ? positiveId(req.body?.unitId, 'Unit Kasubag') : null
      const roleCheck = await client.query(
        `SELECT code FROM cuti.roles WHERE code = ANY($1::varchar[])`,
        [roles],
      )
      if (roleCheck.rowCount !== roles.length) throw new HttpError(400, 'Satu atau lebih role tidak tersedia.')
      const currentRoleCodes = currentRolesResult.rows.map((role) => role.code)
      const isCurrentAdmin = current.is_active && currentRoleCodes.includes('ADMIN')
      const remainsAdmin = isActive && roles.includes('ADMIN')
      if (String(id) === String(req.user.id) && (!isActive || !remainsAdmin)) {
        throw new HttpError(409, 'Akun Admin yang sedang digunakan tidak dapat dinonaktifkan atau kehilangan role Admin.')
      }
      if (isCurrentAdmin && !remainsAdmin) {
        const otherAdmins = await client.query(
          `SELECT count(*)::integer AS total
           FROM cuti.users u
           WHERE u.id <> $1 AND u.is_active
             AND EXISTS (
               SELECT 1 FROM cuti.user_roles ur JOIN cuti.roles r ON r.id = ur.role_id
               WHERE ur.user_id = u.id AND ur.revoked_at IS NULL AND r.code = 'ADMIN'
             )`,
          [id],
        )
        if (!otherAdmins.rows[0].total) throw new HttpError(409, 'Simpan minimal satu akun Admin aktif.')
      }
      if (unitId) {
        const unit = await client.query(
          `SELECT id FROM cuti.organizational_units
           WHERE id = $1 AND is_active AND deleted_at IS NULL`,
          [unitId],
        )
        if (!unit.rowCount) throw new HttpError(400, 'Pilih unit Kasubag yang aktif.')
      }
      if (employeeId) {
        const employee = await client.query(
          `SELECT id, employment_status, user_id FROM cuti.employees
           WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
          [employeeId],
        )
        if (!employee.rowCount) throw new HttpError(404, 'Data pegawai tidak ditemukan.')
        if (employee.rows[0].user_id && String(employee.rows[0].user_id) !== String(id)) {
          throw new HttpError(409, 'Pegawai sudah terhubung ke akun lain.')
        }
        if (isActive && employee.rows[0].employment_status !== 'ACTIVE') {
          throw new HttpError(409, 'Akun pegawai nonaktif tidak dapat diaktifkan.')
        }
      }

      const currentRoles = new Map(currentRolesResult.rows.map((role) => [role.code, role.organizational_unit_id]))
      const roleChanged = roles.length !== currentRoles.size
        || roles.some((code) =>
          !currentRoles.has(code)
          || String(code === 'KASUBAG' ? unitId : '') !== String(currentRoles.get(code) || ''),
        )
      const employeeChanged = String(employeeId || '') !== String(existingEmployeeId || '')
      const passwordChanged = Boolean(password)
      await client.query(
        `UPDATE cuti.users
         SET username = $2, email = $3, full_name = $4,
             password_hash = CASE WHEN $5::text = '' THEN password_hash ELSE crypt($5, gen_salt('bf', 12)) END,
             is_active = $6,
             deactivated_at = CASE WHEN $6 THEN NULL ELSE COALESCE(deactivated_at, now()) END,
             updated_at = now()
         WHERE id = $1`,
        [id, username, email, fullName, password, isActive],
      )
      if (employeeChanged) {
        if (existingEmployeeId) {
          await client.query(`UPDATE cuti.employees SET user_id = NULL, updated_at = now() WHERE id = $1`, [existingEmployeeId])
        }
        if (employeeId) {
          await client.query(`UPDATE cuti.employees SET user_id = $2, updated_at = now() WHERE id = $1`, [employeeId, id])
        }
      }
      if (roleChanged || employeeChanged) await replaceUserRoles(client, id, roles, unitId, req.user.id)
      if (!isActive || roleChanged || employeeChanged || passwordChanged) {
        await client.query(
          `UPDATE cuti.user_sessions SET revoked_at = now()
           WHERE user_id = $1 AND revoked_at IS NULL`,
          [id],
        )
      }
      await writeAudit(client, req, isActive ? 'ACCOUNT_UPDATED' : 'ACCOUNT_DEACTIVATED', 'USER', id, {
        username: current.username,
        email: current.email,
        fullName: current.full_name,
        isActive: current.is_active,
        roles: currentRoleCodes,
        employeeId: existingEmployeeId,
        roleUnits: currentRolesResult.rows.map((role) => ({
          code: role.code,
          unitId: role.organizational_unit_id,
        })),
      }, {
        username,
        email,
        fullName,
        isActive,
        roles,
        employeeId,
        passwordChanged,
      })
    })
    res.json({ ok: true })
  }))
}
