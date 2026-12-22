import { HttpError } from '../cancellation.js'

// Route admin kalender kerja: versi (baca), kategori, dan tanggal (CRUD). Dipindah verbatim dari index.js.
export function registerCalendar(app, { pool, requireAuth, asyncRoute, positiveId, optionalId, requireAdmin, requireCalendarAdmin, transaction, writeAudit, parseDate }) {
  app.get('/api/admin/calendar/versions', requireAuth, asyncRoute(async (req, res) => {
    // Audit T9: data seluruh versi (termasuk draf) hanya untuk pengelola kalender.
    requireCalendarAdmin(req.user)
    const result = await pool.query(
      `SELECT id, code, name, status, effective_from::text, effective_to::text
       FROM cuti.work_calendar_versions
       ORDER BY effective_from DESC, created_at DESC`,
    )
    res.json({ items: result.rows })
  }))

  // ------------------------------------------------------------
  // KATEGORI TANGGAL KALENDER (Admin & HR_ANALYST)
  // ------------------------------------------------------------

  const CALENDAR_CATEGORY_BEHAVIORS = ['SKIP', 'BLOCK', 'INFO']
  const CALENDAR_CATEGORY_CODE = /^[A-Z][A-Z0-9_]{2,29}$/
  const CALENDAR_CATEGORY_COLOR = /^#[0-9A-Fa-f]{6}$/

  async function requireCalendarCategory(client, code) {
    const normalized = String(code || '').toUpperCase()
    const result = await client.query(
      `SELECT code FROM cuti.calendar_date_categories WHERE code = $1`,
      [normalized],
    )
    if (!result.rowCount) throw new HttpError(400, 'Jenis tanggal tidak valid.')
    return normalized
  }

  function validateCategoryInput(body, partial = false) {
    const out = {}
    if (!partial || body.code !== undefined) {
      const code = String(body?.code || '').trim().toUpperCase()
      if (!CALENDAR_CATEGORY_CODE.test(code)) {
        throw new HttpError(400, 'Kode kategori harus 3–30 huruf kapital, angka, atau garis bawah.')
      }
      out.code = code
    }
    if (!partial || body.name !== undefined) {
      const name = String(body?.name || '').trim()
      if (name.length < 3 || name.length > 100) throw new HttpError(400, 'Nama kategori harus 3–100 karakter.')
      out.name = name
    }
    if (!partial || body.behavior !== undefined) {
      const behavior = String(body?.behavior || '').toUpperCase()
      if (!CALENDAR_CATEGORY_BEHAVIORS.includes(behavior)) {
        throw new HttpError(400, 'Perilaku harus salah satu dari SKIP, BLOCK, atau INFO.')
      }
      out.behavior = behavior
    }
    if (!partial || body.color !== undefined) {
      const color = String(body?.color || '').trim()
      if (!CALENDAR_CATEGORY_COLOR.test(color)) throw new HttpError(400, 'Warna harus berupa kode hex #RRGGBB.')
      out.color = color
    }
    if (body.icon !== undefined) out.icon = String(body.icon || '').trim() || null
    if (body.description !== undefined) out.description = String(body.description || '').trim() || null
    return out
  }

  app.get('/api/admin/calendar/categories', requireAuth, asyncRoute(async (req, res) => {
    requireCalendarAdmin(req.user)
    const result = await pool.query(
      `SELECT c.id, c.code, c.name, c.behavior, c.color, c.icon, c.description,
              c.is_system, c.created_at::text, c.updated_at::text,
              (SELECT count(*) FROM cuti.work_calendar_dates d WHERE d.date_type = c.code) AS usage_count
       FROM cuti.calendar_date_categories c
       ORDER BY c.is_system DESC, c.name`,
    )
    res.json({ items: result.rows, behaviors: CALENDAR_CATEGORY_BEHAVIORS })
  }))

  app.post('/api/admin/calendar/categories', requireAuth, asyncRoute(async (req, res) => {
    requireCalendarAdmin(req.user)
    const input = validateCategoryInput(req.body)
    try {
      const result = await pool.query(
        `INSERT INTO cuti.calendar_date_categories
           (code, name, behavior, color, icon, description, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$7)
         RETURNING id, code, name, behavior, color, icon, description, is_system`,
        [input.code, input.name, input.behavior, input.color, input.icon, input.description, req.user.id],
      )
      res.status(201).json({ item: result.rows[0] })
    } catch (error) {
      if (error?.code === '23505') throw new HttpError(409, 'Kode kategori sudah digunakan.')
      throw error
    }
  }))

  app.put('/api/admin/calendar/categories/:id', requireAuth, asyncRoute(async (req, res) => {
    requireCalendarAdmin(req.user)
    const id = positiveId(req.params.id, 'Kategori')
    const current = await pool.query(
      `SELECT c.id, c.code, c.behavior, c.is_system,
              (SELECT COUNT(*)::int FROM cuti.work_calendar_dates d WHERE d.date_type = c.code) AS usage_count
       FROM cuti.calendar_date_categories c
       WHERE c.id = $1`,
      [id],
    )
    if (!current.rowCount) throw new HttpError(404, 'Kategori tidak ditemukan.')
    const currentRow = current.rows[0]
    if (currentRow.is_system) throw new HttpError(403, 'Kategori bawaan tidak dapat diubah.')
    const input = validateCategoryInput(req.body)
    if (
      Number(currentRow.usage_count || 0) > 0 &&
      (input.code !== currentRow.code || input.behavior !== currentRow.behavior)
    ) {
      throw new HttpError(
        409,
        'Kode dan perilaku kategori yang sudah dipakai pada tanggal kalender tidak dapat diubah.',
      )
    }
    try {
      const result = await pool.query(
        `UPDATE cuti.calendar_date_categories
         SET code = $2, name = $3, behavior = $4, color = $5, icon = $6,
             description = $7, updated_by = $8
         WHERE id = $1
         RETURNING id, code, name, behavior, color, icon, description, is_system`,
        [id, input.code, input.name, input.behavior, input.color, input.icon, input.description, req.user.id],
      )
      res.json({ item: result.rows[0] })
    } catch (error) {
      if (error?.code === '23505') throw new HttpError(409, 'Kode kategori sudah digunakan.')
      throw error
    }
  }))

  app.delete('/api/admin/calendar/categories/:id', requireAuth, asyncRoute(async (req, res) => {
    requireCalendarAdmin(req.user)
    const id = positiveId(req.params.id, 'Kategori')
    const current = await pool.query(
      `SELECT id, code, is_system FROM cuti.calendar_date_categories WHERE id = $1`,
      [id],
    )
    if (!current.rowCount) throw new HttpError(404, 'Kategori tidak ditemukan.')
    if (current.rows[0].is_system) throw new HttpError(403, 'Kategori bawaan tidak dapat dihapus.')
    const used = await pool.query(
      `SELECT 1 FROM cuti.work_calendar_dates WHERE date_type = $1 LIMIT 1`,
      [current.rows[0].code],
    )
    if (used.rowCount) throw new HttpError(409, 'Kategori masih digunakan oleh tanggal kalender dan tidak dapat dihapus.')
    await pool.query(`DELETE FROM cuti.calendar_date_categories WHERE id = $1`, [id])
    res.json({ ok: true })
  }))

  app.get('/api/admin/calendar', requireAuth, asyncRoute(async (req, res) => {
    // Audit T9: daftar tanggal semua versi/unit hanya untuk pengelola kalender.
    requireCalendarAdmin(req.user)
    const values = []
    const conditions = []
    const add = (value) => {
      values.push(value)
      return `$${values.length}`
    }

    const versionId = optionalId(req.query.versionId, 'Versi kalender')
    if (versionId) conditions.push(`d.calendar_version_id = ${add(versionId)}`)

    const month = Number(req.query.month)
    if (month >= 1 && month <= 12) {
      conditions.push(`extract(month FROM d.calendar_date) = ${add(month)}`)
    }

    const year = Number(req.query.year)
    if (year >= 2000 && year <= 2100) {
      conditions.push(`extract(year FROM d.calendar_date) = ${add(year)}`)
    }

    const dateType = String(req.query.dateType || '').toUpperCase()
    if (CALENDAR_CATEGORY_CODE.test(dateType)) {
      conditions.push(`d.date_type = ${add(dateType)}`)
    }

    const status = String(req.query.status || '')
    if (status === 'active') conditions.push(`d.is_active = true`)
    else if (status === 'inactive') conditions.push(`d.is_active = false`)

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''

    const countResult = await pool.query(
      `SELECT count(*)::integer AS total FROM cuti.work_calendar_dates d ${where}`,
      values,
    )

    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200)
    const offset = Math.max(Number(req.query.offset) || 0, 0)
    values.push(limit, offset)

    const rows = await pool.query(
      `SELECT d.id, d.calendar_version_id, v.name AS version_name, v.status AS version_status,
              d.calendar_date::text, d.date_type, d.title, d.description,
              d.scope_type, d.organizational_unit_id,
              ou.name AS unit_name, d.is_active,
              d.created_at, d.updated_at,
              u.full_name AS created_by_name
       FROM cuti.work_calendar_dates d
       JOIN cuti.work_calendar_versions v ON v.id = d.calendar_version_id
       LEFT JOIN cuti.organizational_units ou ON ou.id = d.organizational_unit_id
       LEFT JOIN cuti.users u ON u.id = d.created_by
       ${where}
       ORDER BY d.calendar_date, d.date_type
       LIMIT $${values.length - 1} OFFSET $${values.length}`,
      values,
    )

    res.json({ items: rows.rows, total: countResult.rows[0].total })
  }))

  app.post('/api/admin/calendar', requireAuth, asyncRoute(async (req, res) => {
    requireCalendarAdmin(req.user)
    const calendarVersionId = positiveId(req.body?.calendarVersionId, 'Versi kalender')
    const calendarDate = String(req.body?.calendarDate || '')
    const dateType = String(req.body?.dateType || '')
    const title = String(req.body?.title || '').trim()
    const description = String(req.body?.description || '').trim() || null
    const scopeType = String(req.body?.scopeType || 'ALL')
    const unitId = scopeType === 'UNIT' ? positiveId(req.body?.unitId, 'Unit kerja') : null
    const isActive = req.body?.isActive
    if (typeof isActive !== 'boolean') throw new HttpError(400, 'Status aktif tidak valid.')

    if (!/^\d{4}-\d{2}-\d{2}$/.test(calendarDate)) throw new HttpError(400, 'Tanggal tidak valid.')
    parseDate(calendarDate)

    await requireCalendarCategory(pool, dateType)

    if (title.length < 3 || title.length > 150) throw new HttpError(400, 'Judul harus berisi 3 sampai 150 karakter.')
    if (!['ALL', 'UNIT'].includes(scopeType)) throw new HttpError(400, 'Cakupan tidak valid.')

    const created = await transaction(async (client) => {
      const versionResult = await client.query(
        `SELECT id, status, effective_from::text, effective_to::text
         FROM cuti.work_calendar_versions WHERE id = $1 FOR SHARE`,
        [calendarVersionId],
      )
      if (!versionResult.rowCount) throw new HttpError(404, 'Versi kalender tidak ditemukan.')
      const version = versionResult.rows[0]
      if (version.status === 'ARCHIVED') throw new HttpError(409, 'Versi kalender yang diarsipkan tidak dapat diubah.')
      if (calendarDate < version.effective_from ||
          (version.effective_to && calendarDate > version.effective_to)) {
        throw new HttpError(400, 'Tanggal harus berada dalam periode efektif versi kalender.')
      }

      if (unitId) {
        const unitResult = await client.query(
          `SELECT id FROM cuti.organizational_units WHERE id = $1 AND is_active AND deleted_at IS NULL`,
          [unitId],
        )
        if (!unitResult.rowCount) throw new HttpError(400, 'Pilih unit kerja yang aktif.')
      }

      // Check duplicate: same date + type + scope + unit on same version.
      const dupCheck = await client.query(
        `SELECT id FROM cuti.work_calendar_dates
         WHERE calendar_version_id = $1
           AND calendar_date = $2::date
           AND date_type = $3
           AND COALESCE(organizational_unit_id, 0) = COALESCE($4, 0)
           AND is_active`,
        [calendarVersionId, calendarDate, dateType, unitId],
      )
      if (dupCheck.rowCount) {
        throw new HttpError(409, 'Tanggal dengan jenis dan cakupan yang sama sudah ada pada versi kalender ini.')
      }

      const result = await client.query(
        `INSERT INTO cuti.work_calendar_dates (
           calendar_version_id, calendar_date, date_type, title, description,
           scope_type, organizational_unit_id, is_active, created_by, updated_by
         ) VALUES ($1,$2::date,$3,$4,$5,$6,$7,$8,$9,$9)
         RETURNING id`,
        [calendarVersionId, calendarDate, dateType, title, description,
         scopeType, unitId, isActive, req.user.id],
      )
      const id = result.rows[0].id

      await writeAudit(client, req, 'CALENDAR_DATE_CREATED', 'CALENDAR_DATE', id, null, {
        calendarVersionId, calendarDate, dateType, title, description, scopeType, unitId, isActive,
      })
      return id
    })

    res.status(201).json({ id: created })
  }))

  app.put('/api/admin/calendar/:id', requireAuth, asyncRoute(async (req, res) => {
    requireCalendarAdmin(req.user)
    const id = positiveId(req.params.id, 'ID tanggal kalender')
    const titleInput = req.body?.title
    const descriptionInput = req.body?.description
    const calendarDateInput = req.body?.calendarDate
    const dateTypeInput = req.body?.dateType
    const scopeTypeInput = req.body?.scopeType
    const isActive = req.body?.isActive

    if (typeof isActive !== 'boolean') throw new HttpError(400, 'Status aktif tidak valid.')

    await transaction(async (client) => {
      const currentResult = await client.query(
        `SELECT id, title, description, is_active, calendar_version_id,
                calendar_date::text, date_type, scope_type, organizational_unit_id
         FROM cuti.work_calendar_dates WHERE id = $1 FOR UPDATE`,
        [id],
      )
      const current = currentResult.rows[0]
      if (!current) throw new HttpError(404, 'Tanggal kalender tidak ditemukan.')
      const title = titleInput === undefined ? current.title : String(titleInput || '').trim()
      const description = descriptionInput === undefined
        ? current.description
        : String(descriptionInput || '').trim() || null
      const calendarDate = calendarDateInput === undefined
        ? current.calendar_date
        : String(calendarDateInput || '')
      const dateType = dateTypeInput === undefined ? current.date_type : String(dateTypeInput || '')
      const scopeType = scopeTypeInput === undefined ? current.scope_type : String(scopeTypeInput || '')
      const unitId = scopeType === 'UNIT'
        ? (req.body?.unitId === undefined
            ? current.organizational_unit_id
            : positiveId(req.body.unitId, 'Unit kerja'))
        : null

      if (title.length < 3 || title.length > 150) {
        throw new HttpError(400, 'Judul harus berisi 3 sampai 150 karakter.')
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(calendarDate)) throw new HttpError(400, 'Tanggal tidak valid.')
      parseDate(calendarDate)
      await requireCalendarCategory(client, dateType)
      if (!['ALL', 'UNIT'].includes(scopeType) || (scopeType === 'UNIT' && !unitId)) {
        throw new HttpError(400, 'Cakupan tanggal tidak valid.')
      }
      const versionResult = await client.query(
        `SELECT status, effective_from::text, effective_to::text
         FROM cuti.work_calendar_versions
         WHERE id = $1 FOR SHARE`,
        [current.calendar_version_id],
      )
      const version = versionResult.rows[0]
      if (!version || version.status === 'ARCHIVED') {
        throw new HttpError(409, 'Versi kalender yang diarsipkan tidak dapat diubah.')
      }
      if (calendarDate < version.effective_from ||
          (version.effective_to && calendarDate > version.effective_to)) {
        throw new HttpError(400, 'Tanggal harus berada dalam periode efektif versi kalender.')
      }
      if (unitId) {
        const unitResult = await client.query(
          `SELECT id FROM cuti.organizational_units
           WHERE id = $1 AND is_active AND deleted_at IS NULL`,
          [unitId],
        )
        if (!unitResult.rowCount) throw new HttpError(400, 'Pilih unit kerja yang aktif.')
      }
      if (isActive) {
        const duplicate = await client.query(
          `SELECT id FROM cuti.work_calendar_dates
           WHERE calendar_version_id = $1
             AND calendar_date = $2::date
             AND date_type = $3
             AND COALESCE(organizational_unit_id, 0) = COALESCE($4, 0)
             AND is_active AND id <> $5`,
          [current.calendar_version_id, calendarDate, dateType, unitId, id],
        )
        if (duplicate.rowCount) {
          throw new HttpError(409, 'Tanggal dengan jenis dan cakupan yang sama sudah ada pada versi kalender ini.')
        }
      }

      await client.query(
        `UPDATE cuti.work_calendar_dates
         SET calendar_date = $2::date, date_type = $3, title = $4, description = $5,
             scope_type = $6, organizational_unit_id = $7, is_active = $8,
             updated_by = $9, updated_at = now()
         WHERE id = $1`,
        [id, calendarDate, dateType, title, description, scopeType, unitId, isActive, req.user.id],
      )

      await writeAudit(client, req, 'CALENDAR_DATE_UPDATED', 'CALENDAR_DATE', id, {
        calendarDate: current.calendar_date,
        dateType: current.date_type,
        title: current.title,
        description: current.description,
        scopeType: current.scope_type,
        unitId: current.organizational_unit_id,
        isActive: current.is_active,
      }, {
        calendarDate,
        dateType,
        title,
        description,
        scopeType,
        unitId,
        isActive,
      })
    })

    res.json({ ok: true })
  }))
}
