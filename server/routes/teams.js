import { HttpError } from '../cancellation.js'

// Route admin tim kerja. Dipindah verbatim dari index.js.
export function registerTeams(app, { pool, requireAuth, asyncRoute, requireAdmin, optionalId, positiveId, transaction, writeAudit }) {
  app.get('/api/admin/teams', requireAuth, asyncRoute(async (req, res) => {
    requireAdmin(req.user)
    const [teams, employees, units] = await Promise.all([
      pool.query(
        `SELECT wt.id, wt.code, wt.name, wt.unit_id, ou.name AS unit_name,
                wt.description, wt.is_active, wt.created_at, wt.updated_at,
                (SELECT count(*)::integer FROM cuti.work_team_members wtm
                 WHERE wtm.work_team_id = wt.id AND wtm.deleted_at IS NULL) AS member_count,
                (SELECT COALESCE(array_agg(wtm.employee_id ORDER BY wtm.employee_id), '{}'::bigint[])
                 FROM cuti.work_team_members wtm
                 WHERE wtm.work_team_id = wt.id AND wtm.deleted_at IS NULL) AS member_ids
         FROM cuti.work_teams wt
         LEFT JOIN cuti.organizational_units ou ON ou.id = wt.unit_id
         WHERE wt.deleted_at IS NULL
         ORDER BY wt.name`,
      ),
      pool.query(
        `SELECT e.id, e.full_name, e.employment_category, e.employment_status,
                a.unit_name
         FROM cuti.employees e
         LEFT JOIN cuti.v_employee_current_assignment a ON a.employee_id = e.id
         WHERE e.deleted_at IS NULL AND e.employment_status = 'ACTIVE'
         ORDER BY e.full_name`,
      ),
      pool.query(`SELECT id, name FROM cuti.organizational_units WHERE deleted_at IS NULL ORDER BY name`),
    ])
    res.json({ items: teams.rows, employees: employees.rows, units: units.rows })
  }))

  app.post('/api/admin/teams', requireAuth, asyncRoute(async (req, res) => {
    requireAdmin(req.user)
    const code = String(req.body?.code || '').trim().toUpperCase()
    const name = String(req.body?.name || '').trim()
    const description = String(req.body?.description || '').trim() || null
    const unitId = optionalId(req.body?.unitId, 'Unit tim')
    if (!/^[A-Z0-9._-]{3,30}$/.test(code)) throw new HttpError(400, 'Kode tim harus 3-30 karakter: huruf, angka, titik, underscore, dash.')
    if (name.length < 3) throw new HttpError(400, 'Nama tim minimal 3 karakter.')
    const result = await transaction(async (client) => {
      const created = await client.query(
        `INSERT INTO cuti.work_teams (code, name, unit_id, description)
         VALUES ($1,$2,$3,$4) RETURNING id, code, name`,
        [code, name, unitId, description],
      )
      await writeAudit(client, req, 'TEAM_CREATED', 'WORK_TEAM', created.rows[0].id, null, { code, name, unitId })
      return created.rows[0]
    })
    res.status(201).json({ team: result })
  }))

  app.put('/api/admin/teams/:id', requireAuth, asyncRoute(async (req, res) => {
    requireAdmin(req.user)
    const id = positiveId(req.params.id, 'ID tim')
    const name = String(req.body?.name || '').trim()
    const description = String(req.body?.description || '').trim() || null
    const unitId = optionalId(req.body?.unitId, 'Unit tim')
    if (name.length < 3) throw new HttpError(400, 'Nama tim minimal 3 karakter.')
    const result = await transaction(async (client) => {
      const currentResult = await client.query(
        `SELECT * FROM cuti.work_teams WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
        [id],
      )
      const current = currentResult.rows[0]
      if (!current) throw new HttpError(404, 'Tim kerja tidak ditemukan.')
      await client.query(
        `UPDATE cuti.work_teams
         SET name = $2, unit_id = $3, description = $4, updated_at = now()
         WHERE id = $1`,
        [id, name, unitId, description],
      )
      await writeAudit(client, req, 'TEAM_UPDATED', 'WORK_TEAM', id,
        { name: current.name, unitId: current.unit_id, description: current.description },
        { name, unitId, description })
      return { id: current.id, code: current.code, name, unitId }
    })
    res.json({ team: result })
  }))

  app.patch('/api/admin/teams/:id/toggle', requireAuth, asyncRoute(async (req, res) => {
    requireAdmin(req.user)
    const id = positiveId(req.params.id, 'ID tim')
    const isActive = req.body?.isActive
    if (typeof isActive !== 'boolean') throw new HttpError(400, 'Status aktif tidak valid.')
    await transaction(async (client) => {
      const currentResult = await client.query(
        `SELECT id, is_active FROM cuti.work_teams WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
        [id],
      )
      const current = currentResult.rows[0]
      if (!current) throw new HttpError(404, 'Tim kerja tidak ditemukan.')
      await client.query(`UPDATE cuti.work_teams SET is_active = $2, updated_at = now() WHERE id = $1`, [id, isActive])
      await writeAudit(client, req, isActive ? 'TEAM_ACTIVATED' : 'TEAM_DEACTIVATED', 'WORK_TEAM', id,
        { isActive: current.is_active }, { isActive })
    })
    res.json({ ok: true })
  }))

  app.put('/api/admin/teams/:id/members', requireAuth, asyncRoute(async (req, res) => {
    requireAdmin(req.user)
    const id = positiveId(req.params.id, 'ID tim')
    const employeeIds = Array.isArray(req.body?.employeeIds) ? req.body.employeeIds : []
    const cleanIds = [...new Set(employeeIds.map((value) => positiveId(value, 'ID anggota tim')))]
    await transaction(async (client) => {
      const teamResult = await client.query(
        `SELECT id, name FROM cuti.work_teams WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
        [id],
      )
      if (!teamResult.rowCount) throw new HttpError(404, 'Tim kerja tidak ditemukan.')
      if (cleanIds.length) {
        const employees = await client.query(
          `SELECT count(*)::integer AS total FROM cuti.employees
           WHERE deleted_at IS NULL AND id = ANY($1::bigint[])`,
          [cleanIds],
        )
        if (Number(employees.rows[0].total) !== cleanIds.length) {
          throw new HttpError(400, 'Sebagian anggota tim tidak ditemukan atau sudah dihapus.')
        }
      }
      const before = await client.query(
        `SELECT employee_id FROM cuti.work_team_members WHERE work_team_id = $1 AND deleted_at IS NULL ORDER BY employee_id`,
        [id],
      )
      await client.query(`DELETE FROM cuti.work_team_members WHERE work_team_id = $1`, [id])
      for (const employeeId of cleanIds) {
        await client.query(
          `INSERT INTO cuti.work_team_members (work_team_id, employee_id, effective_from)
           VALUES ($1,$2,current_date)`,
          [id, employeeId],
        )
      }
      await writeAudit(client, req, 'TEAM_MEMBERS_UPDATED', 'WORK_TEAM', id,
        { employeeIds: before.rows.map((row) => row.employee_id) },
        { employeeIds: cleanIds })
    })
    res.json({ ok: true, employeeIds: cleanIds })
  }))
}
