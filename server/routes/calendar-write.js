import path from 'node:path'
import { HttpError } from '../cancellation.js'

// Route tulis kalender: versi, marker, grid, impor. Dipindah verbatim dari index.js.
export function registerCalendarWrite(app, { pool, requireAuth, asyncRoute, positiveId, optionalId, requireCalendarAdmin, transaction, writeAudit, parseDate, guardUpload, upload }) {
  app.post('/api/admin/calendar/versions', requireAuth, asyncRoute(async (req, res) => {
    requireCalendarAdmin(req.user)
    const code = String(req.body?.code || '').trim()
    const name = String(req.body?.name || '').trim()
    const effectiveFrom = String(req.body?.effectiveFrom || '')
    const effectiveTo = req.body?.effectiveTo ? String(req.body?.effectiveTo) : null
    const status = String(req.body?.status || 'DRAFT')

    if (!/^[A-Za-z0-9._-]{3,30}$/.test(code)) {
      throw new HttpError(400, 'Kode versi harus 3-30 karakter: huruf, angka, titik, underscore, dash.')
    }
    if (name.length < 3 || name.length > 150) throw new HttpError(400, 'Nama versi harus 3-150 karakter.')
    if (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveFrom)) throw new HttpError(400, 'Tanggal mulai efektif tidak valid.')
    if (effectiveTo && !/^\d{4}-\d{2}-\d{2}$/.test(effectiveTo)) throw new HttpError(400, 'Tanggal akhir efektif tidak valid.')
    if (!['DRAFT', 'ACTIVE', 'ARCHIVED'].includes(status)) throw new HttpError(400, 'Status versi tidak valid.')

    parseDate(effectiveFrom)
    if (effectiveTo) parseDate(effectiveTo)
    if (effectiveTo && effectiveTo < effectiveFrom) throw new HttpError(400, 'Tanggal akhir harus setelah tanggal mulai.')

    const created = await transaction(async (client) => {
      if (status === 'ACTIVE') {
        const overlap = await client.query(
          `SELECT id FROM cuti.work_calendar_versions
           WHERE status = 'ACTIVE'
             AND effective_from <= $2::date
             AND (effective_to IS NULL OR effective_to >= $1::date)`,
          [effectiveFrom, effectiveTo || '9999-12-31']
        )
        if (overlap.rowCount) throw new HttpError(409, 'Terdapat versi ACTIVE lain yang periode-nya tumpang tindih.')
      }

      const result = await client.query(
        `INSERT INTO cuti.work_calendar_versions (code, name, effective_from, effective_to, status, created_by, published_at)
         VALUES ($1,$2,$3::date,$4::date,$5::varchar,$6,CASE WHEN $5='ACTIVE' THEN now() END)
         RETURNING id`,
        [code, name, effectiveFrom, effectiveTo, status, req.user.id]
      )
      await writeAudit(client, req, 'CALENDAR_VERSION_CREATED', 'CALENDAR_VERSION', result.rows[0].id, null, {
        code, name, effectiveFrom, effectiveTo, status
      })
      return result.rows[0].id
    })
    res.status(201).json({ id: created })
  }))

  app.put('/api/admin/calendar/versions/:id', requireAuth, asyncRoute(async (req, res) => {
    requireCalendarAdmin(req.user)
    const id = positiveId(req.params.id, 'ID versi kalender')
    const nameInput = req.body?.name
    const effectiveFromInput = req.body?.effectiveFrom
    const effectiveToInput = req.body?.effectiveTo
    const statusInput = req.body?.status

    await transaction(async (client) => {
      const currentResult = await client.query(
        `SELECT id, code, name, status, effective_from::text, effective_to::text
         FROM cuti.work_calendar_versions WHERE id = $1 FOR UPDATE`,
        [id]
      )
      const current = currentResult.rows[0]
      if (!current) throw new HttpError(404, 'Versi kalender tidak ditemukan.')

      const name = nameInput === undefined ? current.name : String(nameInput || '').trim()
      const effectiveFrom = effectiveFromInput === undefined ? current.effective_from : String(effectiveFromInput || '')
      const effectiveTo = effectiveToInput === undefined ? current.effective_to : (effectiveToInput ? String(effectiveToInput) : null)
      const status = statusInput === undefined ? current.status : String(statusInput || '')

      if (name.length < 3 || name.length > 150) throw new HttpError(400, 'Nama versi harus 3-150 karakter.')
      if (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveFrom)) throw new HttpError(400, 'Tanggal mulai efektif tidak valid.')
      if (effectiveTo && !/^\d{4}-\d{2}-\d{2}$/.test(effectiveTo)) throw new HttpError(400, 'Tanggal akhir efektif tidak valid.')
      if (!['DRAFT', 'ACTIVE', 'ARCHIVED'].includes(status)) throw new HttpError(400, 'Status versi tidak valid.')

      parseDate(effectiveFrom)
      if (effectiveTo) parseDate(effectiveTo)
      if (effectiveTo && effectiveTo < effectiveFrom) throw new HttpError(400, 'Tanggal akhir harus setelah tanggal mulai.')

      if (current.status === 'ARCHIVED' && status !== 'ARCHIVED') {
        throw new HttpError(409, 'Versi ARCHIVED tidak dapat diubah kembali.')
      }
      if (status === 'ACTIVE' && current.status !== 'ACTIVE') {
        const overlap = await client.query(
          `SELECT id FROM cuti.work_calendar_versions
           WHERE id <> $1 AND status = 'ACTIVE'
             AND effective_from <= $3::date
             AND (effective_to IS NULL OR effective_to >= $2::date)`,
          [id, effectiveFrom, effectiveTo || '9999-12-31']
        )
        if (overlap.rowCount) throw new HttpError(409, 'Terdapat versi ACTIVE lain yang periode-nya tumpang tindih.')
      }

      await client.query(
        `UPDATE cuti.work_calendar_versions
         SET name = $2, effective_from = $3::date, effective_to = $4::date,
             status = $5::varchar, published_at = CASE WHEN $5 = 'ACTIVE' AND published_at IS NULL THEN now() ELSE published_at END,
             updated_at = now()
         WHERE id = $1`,
        [id, name, effectiveFrom, effectiveTo, status]
      )

      await writeAudit(client, req, 'CALENDAR_VERSION_UPDATED', 'CALENDAR_VERSION', id, {
        name: current.name,
        effectiveFrom: current.effective_from,
        effectiveTo: current.effective_to,
        status: current.status
      }, {
        name, effectiveFrom, effectiveTo, status
      })
    })
    res.json({ ok: true })
  }))

  app.delete('/api/admin/calendar/versions/:id', requireAuth, asyncRoute(async (req, res) => {
    requireCalendarAdmin(req.user)
    const id = positiveId(req.params.id, 'ID versi kalender')

    await transaction(async (client) => {
      const currentResult = await client.query(
        `SELECT id, status FROM cuti.work_calendar_versions WHERE id = $1 FOR UPDATE`,
        [id]
      )
      const current = currentResult.rows[0]
      if (!current) throw new HttpError(404, 'Versi kalender tidak ditemukan.')
      if (current.status === 'ACTIVE') throw new HttpError(409, 'Versi ACTIVE tidak dapat dihapus. Arsipkan dahulu.')

      await client.query(`DELETE FROM cuti.work_calendar_dates WHERE calendar_version_id = $1`, [id])
      await client.query(`DELETE FROM cuti.work_calendar_versions WHERE id = $1`, [id])

      await writeAudit(client, req, 'CALENDAR_VERSION_DELETED', 'CALENDAR_VERSION', id, { status: current.status }, null)
    })
    res.json({ ok: true })
  }))

  // ============================================================
  // CALENDAR MARKERS (untuk DatePicker / tampilan pegawai)
  // Resolusi versi ACTIVE otomatis & hormati cakupan unit pegawai.
  // ============================================================

  app.get('/api/calendar/markers', requireAuth, asyncRoute(async (req, res) => {
    const year = Number(req.query.year)
    const month = Number(req.query.month)
    if (!year || year < 2000 || year > 2100) throw new HttpError(400, 'Tahun tidak valid.')
    if (!month || month < 1 || month > 12) throw new HttpError(400, 'Bulan tidak valid.')

    const monthStart = new Date(Date.UTC(year, month - 1, 1))
    const monthEnd = new Date(Date.UTC(year, month, 0))
    const anchor = monthStart.toISOString().slice(0, 10)

    const versionResult = await pool.query(
      `SELECT id, code, name FROM cuti.work_calendar_versions
       WHERE status = 'ACTIVE' AND effective_from <= $1
         AND (effective_to IS NULL OR effective_to >= $1)
       ORDER BY effective_from DESC LIMIT 1`,
      [anchor],
    )
    const version = versionResult.rows[0] || null

    let unitId = null
    if (req.user.employee?.id) {
      const assignment = await pool.query(
        `SELECT organizational_unit_id FROM cuti.v_employee_current_assignment WHERE employee_id = $1`,
        [req.user.employee.id],
      )
      unitId = assignment.rows[0]?.organizational_unit_id || null
    }

    const categoriesResult = await pool.query(
      `SELECT code, name, behavior, color, icon FROM cuti.calendar_date_categories ORDER BY name`,
    )
    const categories = categoriesResult.rows

    let markers = []
    if (version) {
      const datesResult = await pool.query(
        `SELECT d.calendar_date::text AS date, d.date_type AS code, d.title,
                c.name, c.behavior, c.color, c.icon, d.scope_type
         FROM cuti.work_calendar_dates d
         JOIN cuti.calendar_date_categories c ON c.code = d.date_type
         WHERE d.calendar_version_id = $1 AND d.is_active
           AND d.calendar_date BETWEEN $2::date AND $3::date
           AND (d.scope_type = 'ALL' OR d.organizational_unit_id = $4)
         ORDER BY d.calendar_date, (c.behavior = 'BLOCK'), (d.scope_type = 'UNIT')`,
        [version.id, monthStart.toISOString().slice(0, 10), monthEnd.toISOString().slice(0, 10), unitId],
      )
      markers = datesResult.rows.map(row => ({
        date: row.date,
        code: row.code,
        title: row.title,
        name: row.name,
        behavior: row.behavior,
        color: row.color,
        icon: row.icon,
        scopeType: row.scope_type,
      }))
    }

    res.json({ year, month, version, categories, markers })
  }))

  // ============================================================
  // CALENDAR GRID VIEW (6 rows Mon-Sun for UI)
  // ============================================================

  /** Rentang 6 minggu Senin-Minggu yang menutupi bulan target. */
  function monthGridRange(year, month) {
    const startOfMonth = new Date(Date.UTC(year, month - 1, 1))
    const endOfMonth = new Date(Date.UTC(year, month, 0))
    const startOfGrid = new Date(startOfMonth)
    const offset = startOfMonth.getUTCDay() === 0 ? 6 : startOfMonth.getUTCDay() - 1
    startOfGrid.setUTCDate(startOfGrid.getUTCDate() - offset)
    const endOfGrid = new Date(endOfMonth)
    const endOffset = endOfMonth.getUTCDay() === 0 ? 0 : 7 - endOfMonth.getUTCDay()
    endOfGrid.setUTCDate(endOfGrid.getUTCDate() + endOffset)
    return { gridStart: startOfGrid.toISOString().slice(0, 10), gridEnd: endOfGrid.toISOString().slice(0, 10) }
  }

  /** Susun grid kalender dari baris tanggal (dipakai admin dan pegawai). */
  function buildMonthGrid(datesRows, year, month, todayStr) {
    const specialDates = new Map()
    for (const row of datesRows) {
      specialDates.set(row.calendar_date, row)
    }
    const { gridStart, gridEnd } = monthGridRange(year, month)
    const startOfGrid = new Date(`${gridStart}T00:00:00Z`)
    const endOfGrid = new Date(`${gridEnd}T00:00:00Z`)
    const grid = []
    let cursor = new Date(startOfGrid)
    while (cursor <= endOfGrid) {
      const week = []
      for (let i = 0; i < 7; i++) {
        const dateStr = cursor.toISOString().slice(0, 10)
        const isCurrentMonth = cursor.getUTCMonth() === month - 1 && cursor.getUTCFullYear() === year
        const special = specialDates.get(dateStr)
        week.push({
          date: dateStr,
          isCurrentMonth,
          isToday: dateStr === todayStr,
          special: special ? {
            type: special.date_type,
            title: special.title,
            isActive: special.is_active,
            scopeType: special.scope_type,
            unitId: special.organizational_unit_id,
            name: special.category_name,
            behavior: special.behavior,
            color: special.color,
            icon: special.icon,
          } : null
        })
        cursor.setUTCDate(cursor.getUTCDate() + 1)
      }
      grid.push(week)
    }
    return grid
  }

  app.get('/api/admin/calendar/grid', requireAuth, asyncRoute(async (req, res) => {
    // Audit T9: grid semua versi/unit hanya untuk pengelola kalender.
    requireCalendarAdmin(req.user)
    const versionId = positiveId(req.query.versionId, 'Versi kalender')
    const year = Number(req.query.year)
    const month = Number(req.query.month)
    if (!year || year < 2000 || year > 2100) throw new HttpError(400, 'Tahun tidak valid.')
    if (!month || month < 1 || month > 12) throw new HttpError(400, 'Bulan tidak valid.')

    const versionResult = await pool.query(
      `SELECT id, status FROM cuti.work_calendar_versions WHERE id = $1`,
      [versionId]
    )
    if (!versionResult.rowCount) throw new HttpError(404, 'Versi kalender tidak ditemukan.')

    const { gridStart, gridEnd } = monthGridRange(year, month)
    const datesResult = await pool.query(
      `SELECT d.calendar_date::text, d.date_type, d.title, d.is_active, d.scope_type, d.organizational_unit_id,
              c.name AS category_name, c.behavior, c.color, c.icon
       FROM cuti.work_calendar_dates d
       JOIN cuti.calendar_date_categories c ON c.code = d.date_type
       WHERE d.calendar_version_id = $1 AND d.is_active
         AND d.calendar_date BETWEEN $2::date AND $3::date
       ORDER BY d.calendar_date, (c.behavior = 'BLOCK'), (d.scope_type = 'UNIT')`,
      [versionId, gridStart, gridEnd]
    )

    const todayStr = new Date().toISOString().slice(0, 10)
    const grid = buildMonthGrid(datesResult.rows, year, month, todayStr)

    const categoriesResult = await pool.query(
      `SELECT id, code, name, behavior, color, icon, is_system
       FROM cuti.calendar_date_categories ORDER BY is_system DESC, name`,
    )

    res.json({
      year, month,
      grid,
      version: versionResult.rows[0],
      categories: categoriesResult.rows,
      dateTypes: categoriesResult.rows.map(row => row.code),
    })
  }))

  // Kalender untuk pegawai (audit T9): versi ACTIVE otomatis, tanggal hanya
  // cakupan unitnya — padanan read-only dari endpoint admin.
  app.get('/api/calendar/grid', requireAuth, asyncRoute(async (req, res) => {
    const year = Number(req.query.year)
    const month = Number(req.query.month)
    if (!year || year < 2000 || year > 2100) throw new HttpError(400, 'Tahun tidak valid.')
    if (!month || month < 1 || month > 12) throw new HttpError(400, 'Bulan tidak valid.')

    const monthStart = new Date(Date.UTC(year, month - 1, 1))
    const anchor = monthStart.toISOString().slice(0, 10)
    const versionResult = await pool.query(
      `SELECT id, code, name, status, effective_from::text, effective_to::text
       FROM cuti.work_calendar_versions
       WHERE status = 'ACTIVE' AND effective_from <= $1
         AND (effective_to IS NULL OR effective_to >= $1)
       ORDER BY effective_from DESC LIMIT 1`,
      [anchor],
    )
    const version = versionResult.rows[0] || null

    let unitId = null
    if (req.user.employee?.id) {
      const assignment = await pool.query(
        `SELECT organizational_unit_id FROM cuti.v_employee_current_assignment WHERE employee_id = $1`,
        [req.user.employee.id],
      )
      unitId = assignment.rows[0]?.organizational_unit_id || null
    }

    let grid = []
    if (version) {
      const { gridStart, gridEnd } = monthGridRange(year, month)
      const datesResult = await pool.query(
        `SELECT d.calendar_date::text, d.date_type, d.title, d.is_active, d.scope_type, d.organizational_unit_id,
                c.name AS category_name, c.behavior, c.color, c.icon
         FROM cuti.work_calendar_dates d
         JOIN cuti.calendar_date_categories c ON c.code = d.date_type
         WHERE d.calendar_version_id = $1 AND d.is_active
           AND d.calendar_date BETWEEN $2::date AND $3::date
           AND (d.scope_type = 'ALL' OR d.organizational_unit_id = $4)
         ORDER BY d.calendar_date, (c.behavior = 'BLOCK'), (d.scope_type = 'UNIT')`,
        [version.id, gridStart, gridEnd, unitId],
      )
      grid = buildMonthGrid(datesResult.rows, year, month, new Date().toISOString().slice(0, 10))
    }

    const categoriesResult = await pool.query(
      `SELECT id, code, name, behavior, color, icon, is_system
       FROM cuti.calendar_date_categories ORDER BY is_system DESC, name`,
    )

    res.json({
      year, month,
      grid,
      version,
      categories: categoriesResult.rows,
      dateTypes: categoriesResult.rows.map(row => row.code),
    })
  }))

  // Versi kalender untuk pegawai (audit T9): hanya versi ACTIVE.
  app.get('/api/calendar/versions', requireAuth, asyncRoute(async (req, res) => {
    const result = await pool.query(
      `SELECT id, code, name, status, effective_from::text, effective_to::text
       FROM cuti.work_calendar_versions
       WHERE status = 'ACTIVE'
       ORDER BY effective_from DESC`,
    )
    res.json({ items: result.rows })
  }))

  // ============================================================
  // CALENDAR IMPORT (preview & commit)
  // ============================================================

  app.post('/api/admin/calendar/import/preview', requireAuth, guardUpload, upload.single('file'), asyncRoute(async (req, res) => {
    requireCalendarAdmin(req.user)
    const versionId = positiveId(req.body?.versionId, 'Versi kalender')
    const file = req.file
    if (!file || !file.buffer?.length) throw new HttpError(400, 'File CSV tidak ditemukan atau kosong.')
    if (file.buffer.includes(0)) throw new HttpError(400, 'File CSV tidak boleh berupa berkas biner.')
    const ext = path.extname(String(file.originalname || '')).toLowerCase()
    const allowedCsvMimes = new Set(['text/csv', 'application/csv', 'text/plain', 'application/vnd.ms-excel', 'application/octet-stream'])
    if (ext !== '.csv' || (file.mimetype && !allowedCsvMimes.has(file.mimetype))) {
      throw new HttpError(400, 'Unggah file dengan format .csv yang valid.')
    }

    const text = file.buffer.toString('utf-8')
    const lines = text.trim().split(/\r?\n/)
    if (lines.length < 2) throw new HttpError(400, 'File CSV kosong atau tidak memiliki data.')
    if (lines.length > 5001) throw new HttpError(400, 'File CSV melebihi batas maksimal 5.000 baris.')

    const headers = lines[0].split(',').map(h => h.trim().toLowerCase())
    const requiredHeaders = ['date', 'type', 'title']
    for (const reqHeader of requiredHeaders) {
      if (!headers.includes(reqHeader)) {
        throw new HttpError(400, `Header CSV wajib ada: ${requiredHeaders.join(', ')}`)
      }
    }

    const versionResult = await pool.query(
      `SELECT id, status, effective_from::text, effective_to::text
       FROM cuti.work_calendar_versions WHERE id = $1`,
      [versionId]
    )
    if (!versionResult.rowCount) throw new HttpError(404, 'Versi kalender tidak ditemukan.')
    if (versionResult.rows[0].status === 'ARCHIVED') throw new HttpError(409, 'Versi ARCHIVED tidak dapat diubah.')

    const version = versionResult.rows[0]
    const validTypesResult = await pool.query(`SELECT code FROM cuti.calendar_date_categories`)
    const validTypes = new Set(validTypesResult.rows.map(row => row.code))
    const rows = []
    const errors = []
    const seen = new Set()

    for (let i = 1; i < lines.length; i++) {
      const line = lines[i].trim()
      if (!line) continue
      const values = line.split(',').map(v => v.trim())
      if (values.length < headers.length) {
        errors.push({ row: i + 1, error: 'Jumlah kolom tidak sesuai header.' })
        continue
      }
      const obj = {}
      for (let j = 0; j < headers.length; j++) obj[headers[j]] = values[j] || ''

      const date = obj.date
      const type = obj.type?.toUpperCase()
      const title = obj.title
      const description = obj.description || null
      const scopeType = (obj.scopetype || 'ALL').toUpperCase()
      const unitCode = obj.unitcode || null
      const isActive = obj.isactive !== 'false'

      const rowErrors = []
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) rowErrors.push('Format tanggal tidak valid (YYYY-MM-DD).')
      else {
        try { parseDate(date) } catch { rowErrors.push('Tanggal tidak valid.') }
      }
      if (!validTypes.has(type)) rowErrors.push('Jenis tanggal tidak valid.')
      if (!title || title.length < 3 || title.length > 150) rowErrors.push('Judul 3-150 karakter.')

      let unitId = null
      if (scopeType === 'UNIT') {
        if (!unitCode) rowErrors.push('Kode unit wajib untuk cakupan UNIT.')
        else {
          const unitResult = await pool.query(
            `SELECT id FROM cuti.organizational_units WHERE code = $1 AND is_active AND deleted_at IS NULL`,
            [unitCode]
          )
          if (!unitResult.rowCount) rowErrors.push(`Unit dengan kode ${unitCode} tidak ditemukan.`)
          else unitId = unitResult.rows[0].id
        }
      } else if (scopeType !== 'ALL') {
        rowErrors.push('Cakupan harus ALL atau UNIT.')
      }

      if (date < version.effective_from || (version.effective_to && date > version.effective_to)) {
        rowErrors.push('Tanggal di luar periode efektif versi kalender.')
      }

      const key = `${date}|${type}|${scopeType}|${unitId || 'ALL'}`
      if (seen.has(key)) rowErrors.push('Duplikat dalam file yang sama.')
      seen.add(key)

      if (rowErrors.length) {
        errors.push({ row: i + 1, error: rowErrors.join('; '), data: obj })
      } else {
        rows.push({ date, type, title, description, scopeType, unitId, isActive })
      }
    }

    const existingCheck = await pool.query(
      `SELECT calendar_date::text, date_type, COALESCE(organizational_unit_id, 0) AS unit_id
       FROM cuti.work_calendar_dates
       WHERE calendar_version_id = $1 AND is_active`,
      [versionId]
    )
    const existing = new Set(existingCheck.rows.map(r => `${r.calendar_date}|${r.date_type}|${r.unit_id}`))

    for (const row of rows) {
      const key = `${row.date}|${row.type}|${row.unitId || 0}`
      if (existing.has(key)) {
        row.duplicateInDb = true
      }
    }

    res.json({
      version: { id: version.id, status: version.status },
      validRows: rows.length,
      rows,
      errors,
      hasErrors: errors.length > 0
    })
  }))

  app.post('/api/admin/calendar/import/commit', requireAuth, asyncRoute(async (req, res) => {
    requireCalendarAdmin(req.user)
    const versionId = positiveId(req.body?.versionId, 'Versi kalender')
    const rows = req.body?.rows
    if (!Array.isArray(rows) || rows.length === 0) throw new HttpError(400, 'Tidak ada data untuk diimpor.')
    if (rows.length > 5000) throw new HttpError(400, 'Jumlah baris impor melebihi batas maksimal 5.000 baris.')

    const versionResult = await pool.query(
      `SELECT id, status, effective_from::text, effective_to::text FROM cuti.work_calendar_versions WHERE id = $1 FOR SHARE`,
      [versionId]
    )
    if (!versionResult.rowCount) throw new HttpError(404, 'Versi kalender tidak ditemukan.')
    const version = versionResult.rows[0]
    if (version.status === 'ARCHIVED') throw new HttpError(409, 'Versi ARCHIVED tidak dapat diubah.')

    const [importCategories, activeUnitsResult] = await Promise.all([
      pool.query(`SELECT code FROM cuti.calendar_date_categories`),
      pool.query(`SELECT id FROM cuti.organizational_units WHERE is_active AND deleted_at IS NULL`),
    ])
    const importTypeSet = new Set(importCategories.rows.map(row => row.code))
    const activeUnitIds = new Set(activeUnitsResult.rows.map(row => String(row.id)))

    const created = await transaction(async (client) => {
      let count = 0
      for (const row of rows) {
        const date = String(row?.date || '').trim()
        const type = String(row?.type || '').trim().toUpperCase()
        const title = String(row?.title || '').trim()
        const scopeType = String(row?.scopeType || 'ALL').trim().toUpperCase()
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue
        try {
          parseDate(date)
        } catch {
          continue
        }
        if (date < version.effective_from || (version.effective_to && date > version.effective_to)) continue
        if (!importTypeSet.has(type)) continue
        if (!title || title.length < 3 || title.length > 150) continue
        if (!['ALL', 'UNIT'].includes(scopeType)) continue

        let unitId = null
        if (scopeType === 'UNIT') {
          const candidateUnitId = optionalId(row?.unitId, 'Unit kalender')
          if (!candidateUnitId || !activeUnitIds.has(String(candidateUnitId))) continue
          unitId = candidateUnitId
        }

        const dupCheck = await client.query(
          `SELECT id FROM cuti.work_calendar_dates
           WHERE calendar_version_id = $1
             AND calendar_date = $2::date
             AND date_type = $3
             AND COALESCE(organizational_unit_id, 0) = COALESCE($4, 0)
             AND is_active`,
          [versionId, date, type, unitId]
        )
        if (dupCheck.rowCount) continue

        await client.query(
          `INSERT INTO cuti.work_calendar_dates (
             calendar_version_id, calendar_date, date_type, title, description,
             scope_type, organizational_unit_id, is_active, created_by, updated_by
           ) VALUES ($1,$2::date,$3,$4,$5,$6,$7,$8,$9,$9)`,
          [versionId, date, type, title, row?.description ? String(row.description).slice(0, 500) : null,
           scopeType, unitId, row?.isActive !== false, req.user.id]
        )
        count++
      }

      await writeAudit(client, req, 'CALENDAR_IMPORTED', 'CALENDAR_VERSION', versionId, null, {
        importedCount: count,
        requestedCount: rows.length
      })
      return count
    })

    res.json({ imported: created })
  }))

  // ============================================================
  // CALENDAR QUICK TOGGLE (for the recent list toggle in UI)
  // ============================================================

  app.patch('/api/admin/calendar/:id/toggle', requireAuth, asyncRoute(async (req, res) => {
    requireCalendarAdmin(req.user)
    const id = positiveId(req.params.id, 'ID tanggal kalender')
    const isActive = req.body?.isActive
    if (typeof isActive !== 'boolean') throw new HttpError(400, 'Status aktif tidak valid.')

    await transaction(async (client) => {
      const currentResult = await client.query(
        `SELECT id, is_active, calendar_version_id, calendar_date::text, date_type,
                scope_type, organizational_unit_id
         FROM cuti.work_calendar_dates WHERE id = $1 FOR UPDATE`,
        [id]
      )
      const current = currentResult.rows[0]
      if (!current) throw new HttpError(404, 'Tanggal kalender tidak ditemukan.')

      const versionResult = await client.query(
        `SELECT status, effective_from::text, effective_to::text
         FROM cuti.work_calendar_versions WHERE id = $1 FOR SHARE`,
        [current.calendar_version_id]
      )
      if (!versionResult.rowCount || versionResult.rows[0].status === 'ARCHIVED') {
        throw new HttpError(409, 'Versi kalender tidak valid atau sudah diarsipkan.')
      }

      if (isActive) {
        const dupCheck = await client.query(
          `SELECT id FROM cuti.work_calendar_dates
           WHERE calendar_version_id = $1
             AND calendar_date = $2::date
             AND date_type = $3
             AND COALESCE(organizational_unit_id, 0) = COALESCE($4, 0)
             AND is_active AND id <> $5`,
          [current.calendar_version_id, current.calendar_date, current.date_type, current.organizational_unit_id, id]
        )
        if (dupCheck.rowCount) throw new HttpError(409, 'Tanggal dengan jenis dan cakupan yang sama sudah aktif.')
      }

      await client.query(
        `UPDATE cuti.work_calendar_dates
         SET is_active = $2, updated_by = $3, updated_at = now()
         WHERE id = $1`,
        [id, isActive, req.user.id]
      )

      await writeAudit(client, req, isActive ? 'CALENDAR_DATE_ACTIVATED' : 'CALENDAR_DATE_DEACTIVATED', 'CALENDAR_DATE', id, {
        isActive: current.is_active
      }, { isActive })
    })
    res.json({ ok: true })
  }))

  // Error handler tunggal setelah seluruh route terdaftar.
}
