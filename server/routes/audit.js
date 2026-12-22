// Route admin audit log. Dipindah verbatim dari index.js.
export function registerAudit(app, { pool, requireAuth, asyncRoute, optionalId, requireAdmin, safeSpreadsheetText }) {
  app.get('/api/admin/audit', requireAuth, asyncRoute(async (req, res) => {
    requireAdmin(req.user)
    const values = []
    const conditions = []
    const add = (value) => {
      values.push(value)
      return `$${values.length}`
    }
    const actorId = optionalId(req.query.actorUserId, 'Actor audit')
    if (actorId !== null) conditions.push(`a.actor_user_id = ${add(actorId)}`)
    const action = String(req.query.action || '').trim()
    if (/^[A-Z0-9_]{3,80}$/i.test(action)) conditions.push(`a.action = ${add(action)}`)
    const role = String(req.query.role || '').trim()
    if (/^[A-Z0-9_]{2,40}$/i.test(role)) conditions.push(`a.actor_role_code = ${add(role)}`)
    const entityType = String(req.query.entityType || '').trim()
    if (/^[A-Z0-9_]{2,80}$/i.test(entityType)) conditions.push(`a.entity_type = ${add(entityType)}`)
    const entityId = optionalId(req.query.entityId, 'Entitas audit')
    if (entityId !== null) conditions.push(`a.entity_id = ${add(entityId)}`)
    const validDate = /^\d{4}-\d{2}-\d{2}$/
    const from = String(req.query.from || '')
    const to = String(req.query.to || '')
    if (validDate.test(from)) conditions.push(`a.created_at >= ${add(from)}::date`)
    if (validDate.test(to)) conditions.push(`a.created_at < (${add(to)}::date + 1)`)
    const search = String(req.query.q || '').trim()
    if (search) {
      const param = add(`%${search}%`)
      conditions.push(`(a.actor_name ILIKE ${param} OR a.entity_label ILIKE ${param} OR a.entity_key ILIKE ${param} OR a.action ILIKE ${param})`)
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    const countResult = await pool.query(`SELECT count(*)::integer AS total FROM cuti.audit_logs a ${where}`, values)
    const limit = Math.min(Math.max(Number(req.query.limit) || 25, 1), 100)
    const offset = Math.max(Number(req.query.offset) || 0, 0)
    const result = await pool.query(
      `SELECT a.id, a.actor_user_id, a.actor_name, a.actor_role_code, a.action,
              a.entity_type, a.entity_id, a.entity_key, a.entity_label,
              a.before_values, a.after_values, a.reason, a.ip_address::text, a.created_at
       FROM cuti.audit_logs a
       ${where}
       ORDER BY a.created_at DESC, a.id DESC
       LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      [...values, limit, offset],
    )
    const facets = await Promise.all([
      pool.query(`SELECT DISTINCT action FROM cuti.audit_logs ORDER BY action`),
      pool.query(`SELECT DISTINCT entity_type FROM cuti.audit_logs ORDER BY entity_type`),
      pool.query(`SELECT DISTINCT actor_user_id AS id, actor_name AS name FROM cuti.audit_logs WHERE actor_user_id IS NOT NULL ORDER BY actor_name`),
      pool.query(`SELECT DISTINCT actor_role_code AS code FROM cuti.audit_logs WHERE actor_role_code IS NOT NULL ORDER BY actor_role_code`),
    ])
    res.json({
      items: result.rows.map((row) => ({
        id: row.id,
        actorUserId: row.actor_user_id,
        actorName: row.actor_name,
        actorRoleCode: row.actor_role_code,
        action: row.action,
        entityType: row.entity_type,
        entityId: row.entity_id,
        entityKey: row.entity_key,
        entityLabel: row.entity_label,
        beforeValues: row.before_values,
        afterValues: row.after_values,
        reason: row.reason,
        ipAddress: row.ip_address,
        createdAt: row.created_at,
      })),
      summary: { total: countResult.rows[0].total },
      filters: { actions: facets[0].rows, entityTypes: facets[1].rows, actors: facets[2].rows, roles: facets[3].rows },
    })
  }))

  app.get('/api/admin/audit/export.csv', requireAuth, asyncRoute(async (req, res) => {
    requireAdmin(req.user)
    const values = []
    const conditions = []
    const add = (value) => {
      values.push(value)
      return `$${values.length}`
    }
    const actorId = optionalId(req.query.actorUserId, 'Actor audit')
    if (actorId !== null) conditions.push(`a.actor_user_id = ${add(actorId)}`)
    const action = String(req.query.action || '').trim()
    if (/^[A-Z0-9_]{3,80}$/i.test(action)) conditions.push(`a.action = ${add(action)}`)
    const role = String(req.query.role || '').trim()
    if (/^[A-Z0-9_]{2,40}$/i.test(role)) conditions.push(`a.actor_role_code = ${add(role)}`)
    const entityType = String(req.query.entityType || '').trim()
    if (/^[A-Z0-9_]{2,80}$/i.test(entityType)) conditions.push(`a.entity_type = ${add(entityType)}`)
    const validDate = /^\d{4}-\d{2}-\d{2}$/
    const from = String(req.query.from || '')
    const to = String(req.query.to || '')
    if (validDate.test(from)) conditions.push(`a.created_at >= ${add(from)}::date`)
    if (validDate.test(to)) conditions.push(`a.created_at < (${add(to)}::date + 1)`)
    const search = String(req.query.q || '').trim()
    if (search) {
      const param = add(`%${search}%`)
      conditions.push(`(a.actor_name ILIKE ${param} OR a.entity_label ILIKE ${param} OR a.entity_key ILIKE ${param} OR a.action ILIKE ${param})`)
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    const result = await pool.query(
      `SELECT a.created_at, a.actor_name, a.actor_role_code, a.action, a.entity_type,
              a.entity_key, a.entity_label, a.reason, a.before_values, a.after_values
       FROM cuti.audit_logs a
       ${where}
       ORDER BY a.created_at DESC, a.id DESC
       LIMIT 10000`,
      values,
    )
    const cell = (value) => `"${safeSpreadsheetText(value).replaceAll('"', '""')}"`
    const lines = [['Waktu', 'Pelaku', 'Role', 'Tindakan', 'Entitas', 'Alasan', 'Sebelum', 'Sesudah'].map(cell).join(',')]
    for (const row of result.rows) {
      const entity = [row.entity_type, row.entity_key || row.entity_label].filter(Boolean).join(': ')
      lines.push([
        row.created_at, row.actor_name || 'Sistem', row.actor_role_code || '', row.action, entity, row.reason || '',
        row.before_values ? JSON.stringify(row.before_values) : '',
        row.after_values ? JSON.stringify(row.after_values) : '',
      ].map(cell).join(','))
    }
    res.setHeader('Content-Disposition', 'attachment; filename="audit-log.csv"')
    res.type('text/csv').send(`\uFEFF${lines.join('\r\n')}`)
  }))
}
