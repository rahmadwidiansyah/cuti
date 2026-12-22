import { mkdir, writeFile, unlink } from 'node:fs/promises'
import path from 'node:path'
import { HttpError } from '../cancellation.js'
import { notifyRequestLifecycle } from '../notifications.js'
import { sortExpression, statusOrderSql } from '../sorting.js'
import { validateUpload, sanitizeFilename } from '../file-validation.js'
import { safeSpreadsheetText } from './reports.js'

// Route pengajuan cuti: riwayat, draft, submit, export, antrean, approval, dan buat pengajuan. Dipindah verbatim dari index.js.
export function registerRequests(app, { pool, requireAuth, asyncRoute, positiveId, hasRole, queueScope, unitScope, visibleEmployeeWhere, requestPattern, getRequestContext, requireEmployee, transaction, writeAudit, guardUpload, upload, safeStoragePath, roleCodes }) {
  const requestStatuses = ['DRAFT', 'SUBMITTED', 'ADMIN_REVIEW', 'RETURNED_FOR_REVISION', 'ADMIN_VERIFIED', 'PERTIMBANGAN_REVIEW', 'KASUBAG_REVIEW', 'KEPSTA_REVIEW', 'PPK_REVIEW', 'APPROVED', 'REJECTED', 'WITHDRAWN', 'CANCELLED']

  const pendingStatusSql = `r.status IN ('SUBMITTED','ADMIN_REVIEW','ADMIN_VERIFIED','PERTIMBANGAN_REVIEW','KASUBAG_REVIEW','KEPSTA_REVIEW','PPK_REVIEW')`

  function buildHistoryQuery(query, employeeId, { ignoreStatus = false, extraWhere = 'TRUE', extraValues = [] } = {}) {
    const values = [...extraValues, employeeId]
    const conditions = [extraWhere, 'r.employee_id = $' + (extraValues.length + 1)]
    const add = (value) => {
      values.push(value)
      return `$${values.length}`
    }
    const year = Number(query.year)
    if (Number.isInteger(year) && year >= 2000 && year <= 2100) {
      conditions.push(`extract(year from r.start_date) = ${add(year)}`)
    }
    const leaveType = String(query.leaveType || '').trim()
    if (/^[A-Z_]{2,30}$/.test(leaveType)) conditions.push(`lt.code = ${add(leaveType)}`)
    const status = String(query.status || '').trim()
    if (!ignoreStatus && requestStatuses.includes(status)) conditions.push(`r.status = ${add(status)}`)
    else if (!ignoreStatus && status === 'PENDING') {
      conditions.push(pendingStatusSql)
    } else if (!ignoreStatus && status === 'CANCELLED') {
      conditions.push(`r.status IN ('WITHDRAWN','CANCELLED')`)
    }
    const validDate = /^\d{4}-\d{2}-\d{2}$/
    const startDate = String(query.startDate || '')
    const endDate = String(query.endDate || '')
    if (validDate.test(startDate)) conditions.push(`r.start_date >= ${add(startDate)}`)
    if (validDate.test(endDate)) conditions.push(`r.end_date <= ${add(endDate)}`)
    const search = String(query.q || '').trim()
    if (search) conditions.push(`r.request_number ILIKE ${add(`%${search}%`)}`)
    return { where: conditions.join(' AND '), values }
  }

  const HISTORY_SORT_FIELDS = {
    requestNumber: 'r.request_number',
    employee: `COALESCE(r.employee_name, '')`,
    leaveType: 'lt.name',
    startDate: 'r.start_date',
    workingDays: 'r.requested_working_days',
    submittedAt: 'COALESCE(r.submitted_at, r.created_at)',
    status: statusOrderSql('r.status'),
  }

  app.get('/api/requests', requireAuth, asyncRoute(async (req, res) => {
    // Admin/approval roles can query by employee_id; regular users see only their own
    const isApprovalRole = hasRole(req.user, 'ADMIN') || hasRole(req.user, 'HR_ANALYST') ||
                           hasRole(req.user, 'KASUBAG') || hasRole(req.user, 'KEPSTA') || hasRole(req.user, 'PPK')
    let employeeId
    let scopeSql = 'TRUE'
    let scopeValues = []

    if (isApprovalRole && req.query.employee_id) {
      employeeId = positiveId(req.query.employee_id, 'Pegawai')
      const scope = await visibleEmployeeWhere(req.user, 'r', 1)
      scopeSql = scope.sql
      scopeValues = scope.values
    } else {
      requireEmployee(req.user)
      employeeId = req.user.employee.id
    }

    const countQuery = buildHistoryQuery(req.query, employeeId, { ignoreStatus: true, extraWhere: scopeSql, extraValues: scopeValues })
    const { where, values } = buildHistoryQuery(req.query, employeeId, { extraWhere: scopeSql, extraValues: scopeValues })
    const [countResult, totalResult] = await Promise.all([
      pool.query(
        `SELECT count(*)::integer AS total,
                count(*) FILTER (WHERE r.status = 'DRAFT')::integer AS draft,
                count(*) FILTER (WHERE ${pendingStatusSql})::integer AS pending,
                count(*) FILTER (WHERE r.status = 'APPROVED')::integer AS approved,
                count(*) FILTER (WHERE r.status = 'REJECTED')::integer AS rejected,
                count(*) FILTER (WHERE r.status = 'RETURNED_FOR_REVISION')::integer AS returned,
                count(*) FILTER (WHERE r.status IN ('WITHDRAWN','CANCELLED'))::integer AS cancelled
         FROM cuti.leave_requests r
         JOIN cuti.leave_types lt ON lt.id = r.leave_type_id
         WHERE ${countQuery.where}`,
        countQuery.values,
      ),
      pool.query(
        `SELECT count(*)::integer AS total
         FROM cuti.leave_requests r
         JOIN cuti.leave_types lt ON lt.id = r.leave_type_id
         WHERE ${where}`,
        values,
      ),
    ])
    const limit = Math.min(Math.max(Number(req.query.limit) || 25, 1), 100)
    const offset = Math.max(Number(req.query.offset) || 0, 0)
    const result = await pool.query(
      `SELECT r.id, r.request_number, r.employee_name, r.leave_type_id, lt.code AS leave_type_code,
              lt.name AS leave_type_name, r.start_date, r.end_date,
              r.requested_working_days, r.status, r.submitted_at, r.created_at
       FROM cuti.leave_requests r
       JOIN cuti.leave_types lt ON lt.id = r.leave_type_id
       WHERE ${where}
       ORDER BY ${sortExpression(req.query, HISTORY_SORT_FIELDS, 'submittedAt', 'r.id DESC')}
       LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      [...values, limit, offset],
    )
    const yearsResult = await pool.query(
      `SELECT DISTINCT extract(year from start_date)::integer AS year
       FROM cuti.leave_requests WHERE employee_id = $1 ORDER BY year DESC`,
      [employeeId],
    )
    res.json({
      items: result.rows,
      total: totalResult.rows[0].total,
      summary: {
        total: countResult.rows[0].total,
        draft: countResult.rows[0].draft,
        pending: countResult.rows[0].pending,
        approved: countResult.rows[0].approved,
        rejected: countResult.rows[0].rejected,
        returned: countResult.rows[0].returned,
        cancelled: countResult.rows[0].cancelled,
      },
      years: yearsResult.rows.map((row) => row.year),
    })
  }))

  app.put('/api/requests/:id/draft', requireAuth, guardUpload, upload.array('attachments', 5), asyncRoute(async (req, res) => {
    requireEmployee(req.user)
    const requestId = positiveId(req.params.id, 'ID pengajuan')
    const reason = String(req.body?.reason || '').trim()
    const address = String(req.body?.address || '').trim()
    const phone = String(req.body?.phone || '').trim()
    if (reason.length < 10) throw new HttpError(400, 'Alasan cuti wajib diisi, minimal 10 karakter.')
    if (address.length < 10) throw new HttpError(400, 'Alamat selama cuti wajib diisi, minimal 10 karakter.')
    if (!/^[0-9+]{8,20}$/.test(phone)) throw new HttpError(400, 'Nomor telepon harus berisi 8 sampai 20 angka atau tanda +.')

    // Daftar lampiran lama yang dipertahankan (JSON string dari FormData).
    let keepIds = []
    if (req.body?.keepAttachmentIds) {
      try {
        const parsed = JSON.parse(req.body.keepAttachmentIds)
        if (Array.isArray(parsed)) keepIds = parsed.map(id => String(id))
      } catch (_) {
        throw new HttpError(400, 'Daftar lampiran yang dipertahankan tidak valid.')
      }
    }
    const savedFiles = []
    const removedFiles = []
    let result
    try {
      result = await transaction(async (client) => {
      const currentResult = await client.query(
        `SELECT * FROM cuti.leave_requests WHERE id = $1 FOR UPDATE`,
        [requestId],
      )
      const current = currentResult.rows[0]
      if (!current) throw new HttpError(404, 'Pengajuan tidak ditemukan.')
      if (String(current.employee_id) !== String(req.user.employee.id)) {
        throw new HttpError(403, 'Anda hanya dapat mengubah draf milik sendiri.')
      }
      // Draf baru dan pengajuan yang dikembalikan untuk perbaikan sama-sama dapat disunting.
      if (!['DRAFT', 'RETURNED_FOR_REVISION'].includes(String(current.status))) {
        throw new HttpError(409, 'Hanya pengajuan berstatus draf atau dikembalikan untuk perbaikan yang dapat diubah.')
      }
      const workingDays = Number(req.body?.workingDays)
      const context = await getRequestContext(
        client,
        req.user,
        String(req.body?.leaveTypeCode || ''),
        String(req.body?.startDate || ''),
        workingDays,
      )
      await client.query(
        `UPDATE cuti.leave_requests
         SET leave_type_id = $2, leave_policy_id = $3, route_id = $4, calendar_version_id = $5,
             start_date = $6, end_date = $7, requested_working_days = $8,
             reason = $9, address_during_leave = $10, phone = $11,
             is_annual_leave = $12, balance_period_year = $13,
             balance_snapshot = $14::jsonb, calculation_snapshot = $15::jsonb,
             updated_at = now()
         WHERE id = $1`,
        [
          current.id,
          context.type.id,
          context.type.policy_id,
          context.route.id,
          context.calendar.id,
          context.startDate,
          context.endDate,
          workingDays,
          reason,
          address,
          phone,
          context.type.deducts_annual_balance,
          context.balanceYear,
          JSON.stringify(context.balance || {}),
          JSON.stringify({ days: context.days }),
        ],
      )
      await client.query(`DELETE FROM cuti.leave_request_days WHERE leave_request_id = $1`, [current.id])
      for (const day of context.days) {
        await client.query(
          `INSERT INTO cuti.leave_request_days
             (leave_request_id, leave_date, day_index, day_class, is_counted, calendar_date_id, note)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [current.id, day.date, day.dayIndex, day.dayClass, day.counted, day.calendarDateId, day.note],
        )
      }
      // Lampiran lama yang tidak dipertahankan dihapus (soft delete).
      const existingAttachments = await client.query(
        `SELECT id, storage_key FROM cuti.leave_attachments
         WHERE leave_request_id = $1 AND deleted_at IS NULL`,
        [current.id],
      )
      for (const oldFile of existingAttachments.rows) {
        if (!keepIds.includes(String(oldFile.id))) {
          await client.query(
            `UPDATE cuti.leave_attachments
             SET deleted_at = now(), deleted_by = $2, deletion_reason = $3
             WHERE id = $1`,
            [oldFile.id, req.user.id, 'Dihapus pemilik saat menyunting draf.'],
          )
          removedFiles.push(oldFile.storage_key)
        }
      }

      // Validasi & simpan lampiran baru.
      const files = req.files || []
      for (const file of files) {
        const validated = await validateUpload(file.buffer, 'ATTACHMENT', file.originalname)
        // Dedup berdasarkan sha256 pada request yang sama.
        const duplicate = await client.query(
          `SELECT 1 FROM cuti.leave_attachments
           WHERE leave_request_id = $1 AND deleted_at IS NULL AND sha256 = $2 LIMIT 1`,
          [current.id, validated.sha256],
        )
        if (duplicate.rowCount) {
          throw new HttpError(400, `File duplikat terdeteksi: ${validated.filename}.`)
        }
        const target = safeStoragePath(validated.storageKey)
        await mkdir(path.dirname(target), { recursive: true })
        await writeFile(target, file.buffer, { flag: 'wx' })
        savedFiles.push(target)
        await client.query(
          `INSERT INTO cuti.leave_attachments
             (leave_request_id, uploaded_by, document_type, original_filename,
              storage_key, detected_mime, file_size, sha256)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [current.id, req.user.id, context.type.code, validated.filename,
            validated.storageKey, validated.mime, validated.size, validated.sha256],
        )
      }

      // Pastikan jumlah lampiran minimal terpenuhi (lama yang dipertahankan + baru).
      if (context.type.requires_attachment) {
        const keptCount = keepIds.filter(id => existingAttachments.rows.some(row => String(row.id) === id)).length
        const totalAttachments = keptCount + files.length
        if (totalAttachments < Number(context.type.attachment_min_count || 0)) {
          throw new HttpError(400, `Jenis cuti ini memerlukan minimal ${context.type.attachment_min_count} lampiran.`)
        }
      }

      await client.query(
        `INSERT INTO cuti.leave_request_events
           (leave_request_id, event_type, from_status, to_status, description,
            actor_user_id, actor_role_code, payload)
         VALUES ($1,'STATUS_CHANGED',$2,$2,$3,$4,'EMPLOYEE',$5::jsonb)`,
        [current.id, current.status,
          current.status === 'RETURNED_FOR_REVISION'
            ? 'Perbaikan pengajuan disimpan oleh pegawai.'
            : 'Draf diperbarui.',
          req.user.id,
          JSON.stringify({
            leaveTypeCode: context.type.code,
            startDate: context.startDate,
            endDate: context.endDate,
            workingDays,
            attachmentsAdded: files.length,
            attachmentsRemoved: removedFiles.length,
          })],
      )
      return {
        id: current.id,
        requestNumber: current.request_number,
        status: current.status,
        endDate: context.endDate,
        workingDays,
      }
      })
    } catch (error) {
      // Rollback DB sudah dilakukan transaction(); bersihkan file baru yang gagal tersimpan.
      await Promise.all(savedFiles.map(key => unlink(key).catch(() => undefined)))
      throw error
    }
    // File lama yang dihapus: hapus dari storage setelah commit berhasil.
    await Promise.all(removedFiles.map(key => unlink(safeStoragePath(key)).catch(() => undefined)))
    res.json({ request: result })
  }))

  app.post('/api/requests/:id/submit', requireAuth, asyncRoute(async (req, res) => {
    requireEmployee(req.user)
    const requestId = positiveId(req.params.id, 'ID pengajuan')
    const result = await transaction(async (client) => {
      const requestResult = await client.query(
        `SELECT r.*, r.start_date::text AS start_date_text, lt.code AS leave_type_code
         FROM cuti.leave_requests r
         JOIN cuti.leave_types lt ON lt.id = r.leave_type_id
         WHERE r.id = $1 FOR UPDATE`,
        [requestId],
      )
      const request = requestResult.rows[0]
      if (!request) throw new HttpError(404, 'Pengajuan tidak ditemukan.')
      if (String(request.employee_id) !== String(req.user.employee.id)) {
        throw new HttpError(403, 'Anda hanya dapat mengirim draf milik sendiri.')
      }
      const resubmit = String(request.status) === 'RETURNED_FOR_REVISION'
      if (String(request.status) !== 'DRAFT' && !resubmit) {
        throw new HttpError(409, 'Hanya pengajuan berstatus draf atau dikembalikan untuk perbaikan yang dapat dikirim.')
      }
      const startDate = String(request.start_date_text || '').slice(0, 10)
      const workingDays = Number(request.requested_working_days)
      const context = await getRequestContext(
        client, req.user, request.leave_type_code, startDate, workingDays,
      )
      // Audit T5: snapshot hari selalu ditulis ulang dari kalender aktif saat
      // dikirim, agar data tersimpan identik dengan hasil validasi — kalender
      // yang berubah setelah draf dibuat tidak lagi menimbulkan perbedaan.
      await rewriteRequestSchedule(client, request, context)
      await submitLeaveRequest(client, req, request, context, workingDays, { resubmit })
      return {
        id: request.id,
        requestNumber: request.request_number,
        status: 'SUBMITTED',
        endDate: context.endDate,
        workingDays,
      }
    })
    res.json({ request: result })
  }))

  app.get('/api/requests/export.csv', requireAuth, asyncRoute(async (req, res) => {
    requireEmployee(req.user)
    const { where, values } = buildHistoryQuery(req.query, req.user.employee.id)
    const result = await pool.query(
      `SELECT r.request_number, lt.name AS leave_type_name,
              r.start_date::text, r.end_date::text, r.requested_working_days,
              r.status, r.submitted_at
       FROM cuti.leave_requests r
       JOIN cuti.leave_types lt ON lt.id = r.leave_type_id
       WHERE ${where}
       ORDER BY ${sortExpression(req.query, HISTORY_SORT_FIELDS, 'submittedAt', 'r.id DESC')}`,
      values,
    )
    const columns = ['Nomor Pengajuan', 'Jenis Cuti', 'Tanggal Mulai', 'Tanggal Selesai', 'Hari Kerja', 'Status', 'Dikirim']
    const csvCell = (value) => {
      const text = safeSpreadsheetText(value)
      return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
    }
    const lines = [columns.join(','), ...result.rows.map((row) => [
      row.request_number, row.leave_type_name, row.start_date, row.end_date,
      row.requested_working_days, row.status, row.submitted_at,
    ].map(csvCell).join(','))]
    const downloadName = sanitizeFilename(`Riwayat-Cuti-${req.user.username}-${new Date().toISOString().slice(0, 10)}.csv`)
    res.setHeader('Content-Type', 'text/csv; charset=utf-8')
    res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`)
    res.send(`\ufeff${lines.join('\r\n')}`)
  }))

  const QUEUE_SORT_FIELDS = {
    requestNumber: 'q.request_number',
    employee: `COALESCE(q.employee_name, '')`,
    unit: `COALESCE(q.employee_unit_name, '')`,
    leaveType: 'lt.name',
    startDate: 'q.start_date',
    workingDays: 'q.requested_working_days',
    submittedAt: `COALESCE(q.submitted_at, '1970-01-01'::timestamp)`,
    status: statusOrderSql('q.request_status'),
  }

  app.get('/api/queue', requireAuth, asyncRoute(async (req, res) => {
    const scope = queueScope(req.user)
    const result = await pool.query(
      `SELECT q.stage_id, q.leave_request_id AS id, q.stage_code, q.role_code,
              q.due_at, q.is_overdue, q.request_number, q.request_status,
              q.employee_id, q.employee_name, q.employee_category,
              q.employee_unit_id, q.employee_unit_name, q.start_date, q.end_date,
              q.requested_working_days, q.submitted_at, s.decision_mode, lt.name AS leave_type_name
       FROM cuti.v_pending_approval_queue q
       JOIN cuti.leave_request_stages s ON s.id = q.stage_id
       JOIN cuti.leave_types lt ON lt.id = q.leave_type_id
       WHERE ${scope.sql}
       ORDER BY ${sortExpression(req.query, QUEUE_SORT_FIELDS, 'submittedAt', 'q.is_overdue DESC, q.leave_request_id DESC')}`,
      scope.values,
    )
    res.json({ items: result.rows })
  }))

  const APPROVAL_SORT_FIELDS = {
    requestNumber: 'r.request_number',
    employee: `COALESCE(r.employee_name, '')`,
    unit: `COALESCE(r.employee_unit_name, '')`,
    leaveType: 'lt.name',
    startDate: 'r.start_date',
    workingDays: 'r.requested_working_days',
    submittedAt: 'COALESCE(r.submitted_at, r.created_at)',
    status: statusOrderSql('r.status'),
  }

  app.get('/api/approvals', requireAuth, asyncRoute(async (req, res) => {
    const roles = roleCodes(req.user).filter(role =>
      ['ADMIN', 'HR_ANALYST', 'KASUBAG', 'KEPSTA', 'PPK'].includes(role),
    )
    if (!roles.length) throw new HttpError(403, 'Akun ini tidak memiliki antrean persetujuan.')
    const values = [roles]
    const clauses = ['s.role_code = ANY($1::varchar[])']
    const placeholder = (value) => {
      values.push(value)
      return `$${values.length}`
    }
    if (hasRole(req.user, 'KASUBAG')) {
      const unitId = unitScope(req.user)
      if (!unitId) throw new HttpError(403, 'Lingkup unit Kasubag belum diatur.')
      clauses.push(`r.employee_unit_id IN (
        WITH RECURSIVE unit_tree AS (
          SELECT id FROM cuti.organizational_units WHERE id = ${placeholder(unitId)}
          UNION ALL
          SELECT child.id FROM cuti.organizational_units child
          JOIN unit_tree parent ON child.parent_id = parent.id
        ) SELECT id FROM unit_tree
      )`)
    }
    if (hasRole(req.user, 'PPK')) clauses.push(`r.employee_category = 'KONTRAK'`)
    if (hasRole(req.user, 'KEPSTA')) clauses.push(`r.employee_category <> 'KONTRAK'`)
    clauses.push(`(s.assignee_user_id IS NULL OR s.assignee_user_id = ${placeholder(req.user.id)})`)

    const result = await pool.query(
      `WITH latest AS (
         SELECT s.* FROM cuti.leave_request_stages s
         WHERE s.attempt_no = (
           SELECT max(attempt_no) FROM cuti.leave_request_stages x
           WHERE x.leave_request_id = s.leave_request_id
         )
       )
       SELECT s.id AS stage_id, r.id, s.stage_code, s.role_code, s.decision_mode,
              s.status AS stage_status, s.due_at, s.completed_at,
              r.status AS request_status, r.decision, r.request_number,
              r.employee_id, r.employee_name, r.employee_category, r.employee_unit_id, r.employee_unit_name,
              r.start_date, r.end_date, r.requested_working_days, r.submitted_at,
              lt.name AS leave_type_name
       FROM latest s
       JOIN cuti.leave_requests r ON r.id = s.leave_request_id
       JOIN cuti.leave_types lt ON lt.id = r.leave_type_id
       WHERE ${clauses.join(' AND ')} AND s.status IN ('ACTIVE', 'COMPLETED')
       ORDER BY ${sortExpression(req.query, APPROVAL_SORT_FIELDS, 'submittedAt', "CASE WHEN s.status = 'ACTIVE' THEN 0 ELSE 1 END, r.id DESC")}
       LIMIT 500`,
      values,
    )

    const items = result.rows.map((row) => {
      let status = 'pending'
      if (row.stage_status === 'COMPLETED') {
        status = (row.decision === 'REJECTED' || row.request_status === 'REJECTED') ? 'rejected' : 'approved'
      }
      return {
        stageId: row.stage_id,
        id: row.id,
        stageCode: row.stage_code,
        roleCode: row.role_code,
        decisionMode: row.decision_mode,
        status,
        requestStatus: row.request_status,
        decision: row.decision || null,
        requestNumber: row.request_number,
        employeeId: row.employee_id,
        employeeName: row.employee_name,
        employeeCategory: row.employee_category,
        employeeUnitId: row.employee_unit_id,
        employeeUnitName: row.employee_unit_name,
        startDate: row.start_date,
        endDate: row.end_date,
        requestedWorkingDays: row.requested_working_days,
        submittedAt: row.submitted_at,
        completedAt: row.completed_at,
        dueAt: row.due_at,
        isOverdue: Boolean(row.due_at && row.stage_status === 'ACTIVE' && new Date(row.due_at) < new Date()),
        leaveTypeName: row.leave_type_name,
      }
    })
    const pendingItems = items.filter(item => item.status === 'pending')
    const isToday = (value) => {
      if (!value) return false
      const date = new Date(value)
      if (Number.isNaN(date.valueOf())) return false
      const nowUTC = new Date(Date.now())
      return date.getUTCFullYear() === nowUTC.getUTCFullYear()
        && date.getUTCMonth() === nowUTC.getUTCMonth()
        && date.getUTCDate() === nowUTC.getUTCDate()
    }
    const summary = {
      pending: pendingItems.length,
      approved: items.filter(item => item.status === 'approved').length,
      rejected: items.filter(item => item.status === 'rejected').length,
      forward: pendingItems.filter(item => item.decisionMode === 'FORWARD').length,
      final: pendingItems.filter(item => item.decisionMode === 'FINAL').length,
      overdue: pendingItems.filter(item => item.isOverdue).length,
      today: pendingItems.filter(item => isToday(item.submittedAt)).length,
      leaveTypes: new Set(pendingItems.map(item => item.leaveTypeName).filter(Boolean)).size,
      units: new Set(pendingItems.map(item => item.employeeUnitName).filter(Boolean)).size,
    }
    const filter = String(req.query.status || '')
    let filteredItems
    if (filter === 'approved') filteredItems = items.filter(item => item.status === 'approved')
    else if (filter === 'rejected') filteredItems = items.filter(item => item.status === 'rejected')
    else if (filter === 'all') filteredItems = items
    else filteredItems = pendingItems
    res.json({ items: filteredItems, summary })
  }))

  // Audit T5: tulis ulang snapshot jadwal (hari, tanggal selesai, versi kalender,
  // snapshot saldo) dari konteks hasil validasi agar data tersimpan selalu
  // identik dengan perhitungan saat pengajuan dikirim.
  async function rewriteRequestSchedule(client, request, context) {
    await client.query(`DELETE FROM cuti.leave_request_days WHERE leave_request_id = $1`, [request.id])
    for (const day of context.days) {
      await client.query(
        `INSERT INTO cuti.leave_request_days
           (leave_request_id, leave_date, day_index, day_class, is_counted, calendar_date_id, note)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [request.id, day.date, day.dayIndex, day.dayClass, day.counted, day.calendarDateId, day.note],
      )
    }
    await client.query(
      `UPDATE cuti.leave_requests
       SET route_id = $2, calendar_version_id = $3, end_date = $4,
           balance_snapshot = $5::jsonb, calculation_snapshot = $6::jsonb, updated_at = now()
       WHERE id = $1`,
      [
        request.id,
        context.route.id,
        context.calendar.id,
        context.endDate,
        JSON.stringify(context.balance || {}),
        JSON.stringify({ days: context.days }),
      ],
    )
  }

  async function submitLeaveRequest(client, req, request, context, workingDays, { resubmit = false } = {}) {
    const requestNumber = request.request_number
    await client.query(
      `UPDATE cuti.leave_requests
       SET status = 'SUBMITTED', submitted_at = now(), updated_at = now()
       WHERE id = $1`,
      [request.id],
    )
    // Kirim ulang setelah dikembalikan memakai percobaan (attempt) baru agar
    // riwayat tahap attempt sebelumnya tetap utuh dan idempotency key unik.
    const attemptResult = await client.query(
      `SELECT COALESCE(MAX(attempt_no), 0) + 1 AS next_attempt
       FROM cuti.leave_request_stages
       WHERE leave_request_id = $1`,
      [request.id],
    )
    const attemptNo = Number(attemptResult.rows[0].next_attempt)
    const steps = await client.query(
      `SELECT step.id, step.step_no, step.stage_code, step.role_code,
              step.unit_scope, step.decision_mode, step.is_final, step.sla_hours
       FROM cuti.approval_route_steps step
       WHERE step.route_id = $1
       ORDER BY step.step_no`,
      [context.route.id],
    )
    for (const [index, step] of steps.rows.entries()) {
      await client.query(
        `INSERT INTO cuti.leave_request_stages (
           leave_request_id, route_step_id, attempt_no, step_no, stage_code, role_code,
           unit_scope, decision_mode, is_final, status, sla_hours,
           activated_at, due_at
         ) VALUES (
           $1,$2,$12,$3,$4,$5,$6,$7,$8,$9,$10,
           CASE WHEN $9::varchar = 'ACTIVE' THEN now() END,
           CASE WHEN $9::varchar = 'ACTIVE' THEN now() + make_interval(hours => $11::int) END
         )`,
        [
          request.id,
          step.id,
          step.step_no,
          step.stage_code,
          step.role_code,
          step.unit_scope,
          step.decision_mode,
          step.is_final,
          index === 0 ? 'ACTIVE' : 'PENDING',
          step.sla_hours,
          step.sla_hours,
          attemptNo,
        ],
      )
    }
    if (context.type.deducts_annual_balance) {
      const balance = await client.query(
        `SELECT id, available_days FROM cuti.leave_balances
         WHERE employee_id = $1 AND leave_type_id = $2 AND period_year = $3
         FOR UPDATE`,
        [context.employee.id, context.type.id, context.balanceYear],
      )
      if (!balance.rowCount) throw new HttpError(409, 'Saldo cuti tahunan belum dialokasikan untuk periode ini.')
      if (Number(balance.rows[0].available_days) < Number(workingDays)) {
        throw new HttpError(409, `Saldo tidak cukup. Tersedia ${balance.rows[0].available_days} hari.`)
      }
      await client.query(
        `INSERT INTO cuti.leave_balance_transactions (
           balance_id, leave_request_id, transaction_type, reserved_delta,
           reason, created_by_user_id, idempotency_key
         ) VALUES ($1,$2,'RESERVATION',$3,$4,$5,$6)`,
        [
          balance.rows[0].id,
          request.id,
          workingDays,
          resubmit
            ? `Reservasi ulang saat pengajuan dikirim ulang (percobaan ${attemptNo})`
            : 'Reservasi saat pengajuan dikirim',
          req.user.id,
          `RESERVE:${request.id}:${attemptNo}`,
        ],
      )
    }
    await client.query(
      `INSERT INTO cuti.leave_request_events (
         leave_request_id, event_type, from_status, to_status, stage_code,
         description, actor_user_id, actor_role_code
       ) VALUES ($1,$2,$3,'SUBMITTED','ADMIN_REVIEW',
                 $4,$5,'EMPLOYEE')`,
      [
        request.id,
        resubmit ? 'RESUBMITTED' : 'SUBMITTED',
        resubmit ? 'RETURNED_FOR_REVISION' : 'DRAFT',
        resubmit
          ? 'Pengajuan diperbaiki dan dikirim ulang; kembali ke antrean Admin.'
          : 'Pengajuan dikirim dan masuk antrean Admin.',
        req.user.id,
      ],
    )
    await writeAudit(client, req, 'LEAVE_SUBMITTED', 'LEAVE_REQUEST', request.id, null, {
      request_number: requestNumber,
      status: 'SUBMITTED',
      attempt_no: attemptNo,
      resubmitted: resubmit,
      leaveTypeCode: context.type.code,
      startDate: context.startDate,
      endDate: context.endDate,
      workingDays,
    })
    await notifyRequestLifecycle(client, {
      eventType: resubmit ? 'RESUBMITTED' : 'SUBMITTED',
      request: {
        id: request.id,
        request_number: requestNumber,
        employee_name: req.user.fullName,
      },
      actor: req.user,
    })
  }

  app.post('/api/requests', requireAuth, guardUpload, upload.array('attachments', 5), asyncRoute(async (req, res) => {
    requireEmployee(req.user)
    const startDate = String(req.body.startDate || '')
    const workingDays = Number(req.body.workingDays)
    const submit = req.body.submit === 'true'
    const reason = String(req.body.reason || '').trim()
    const address = String(req.body.address || '').trim()
    const phone = String(req.body.phone || '').trim()
    if (reason.length < 10) throw new HttpError(400, 'Alasan cuti wajib diisi, minimal 10 karakter.')
    if (address.length < 10) throw new HttpError(400, 'Alamat selama cuti wajib diisi, minimal 10 karakter.')
    if (!/^[0-9+]{8,20}$/.test(phone)) throw new HttpError(400, 'Nomor telepon harus berisi 8 sampai 20 angka atau tanda +.')

    const client = await pool.connect()
    const savedFiles = []
    let committed = false
    try {
      await client.query('BEGIN')
      const context = await getRequestContext(
        client,
        req.user,
        String(req.body.leaveTypeCode || ''),
        startDate,
        workingDays,
      )
      const files = req.files || []
      if (context.type.requires_attachment && files.length < context.type.attachment_min_count) {
        throw new HttpError(400, `Jenis cuti ini memerlukan minimal ${context.type.attachment_min_count} lampiran.`)
      }
      const attachments = []
      const seenHashes = new Set()
      for (const file of files) {
        const validated = await validateUpload(file.buffer, 'ATTACHMENT', file.originalname)
        if (seenHashes.has(validated.sha256)) {
          throw new HttpError(400, `File duplikat terdeteksi: ${validated.filename}.`)
        }
        seenHashes.add(validated.sha256)
        const target = safeStoragePath(validated.storageKey)
        await mkdir(path.dirname(target), { recursive: true })
        await writeFile(target, file.buffer, { flag: 'wx' })
        savedFiles.push(target)
        attachments.push({
          key: validated.storageKey,
          filename: validated.filename,
          mime: validated.mime,
          size: validated.size,
          sha: validated.sha256,
        })
      }

      if (submit && context.type.deducts_annual_balance) {
        if (!context.balance) throw new HttpError(409, 'Saldo cuti tahunan belum dialokasikan untuk periode ini.')
        if (Number(context.balance.available_days) < workingDays) {
          throw new HttpError(409, `Saldo tidak cukup. Tersedia ${context.balance.available_days} hari.`)
        }
      }

      const pattern = await requestPattern(client)
      const requestNumber = (
        await client.query(
          `SELECT cuti.fn_next_document_number(NULL, NULL, $1::smallint, 'REQUEST_NUMBER', $2::varchar) AS number`,
          [Number(context.startDate.slice(0, 4)), pattern],
        )
      ).rows[0].number
      const annual = context.type.deducts_annual_balance
      const history = await client.query(
        `SELECT count(*)::integer AS total
         FROM cuti.leave_requests WHERE employee_id = $1`,
        [context.employee.id],
      )
      const requestResult = await client.query(
        `INSERT INTO cuti.leave_requests (
           request_number, employee_id, employee_category, employee_name,
           employee_identity_type, employee_identity_number, employee_unit_id,
           employee_unit_name, employee_position_name, employee_profession,
           employee_join_date, leave_type_id, leave_policy_id, route_id,
           calendar_version_id, start_date, end_date, requested_working_days,
           reason, address_during_leave, phone, is_annual_leave,
           balance_period_year, balance_snapshot, leave_history_snapshot,
           calculation_snapshot, created_by_user_id
         ) VALUES (
           $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,
           $16,$17,$18,$19,$20,$21,$22,$23,$24::jsonb,$25::jsonb,$26::jsonb,$27
         )
         RETURNING id, request_number, status`,
        [
          requestNumber,
          context.employee.id,
          context.employee.employment_category,
          context.employee.full_name,
          context.employee.employment_category === 'KONTRAK' ? 'NIK' : 'NIP',
          context.employee.nik || context.employee.nip,
          context.employee.organizational_unit_id,
          context.employee.unit_name,
          context.employee.position_name,
          context.employee.profession,
          context.employee.join_date,
          context.type.id,
          context.type.policy_id,
          context.route.id,
          context.calendar.id,
          context.startDate,
          context.endDate,
          context.workingDays,
          reason,
          address,
          phone,
          annual,
          context.balanceYear,
          JSON.stringify(context.balance || {}),
          JSON.stringify({ priorRequests: history.rows[0].total }),
          JSON.stringify({ days: context.days }),
          req.user.id,
        ],
      )
      const request = requestResult.rows[0]

      for (const day of context.days) {
        await client.query(
          `INSERT INTO cuti.leave_request_days
             (leave_request_id, leave_date, day_index, day_class, is_counted, calendar_date_id, note)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [request.id, day.date, day.dayIndex, day.dayClass, day.counted, day.calendarDateId, day.note],
        )
      }
      for (const file of attachments) {
        await client.query(
          `INSERT INTO cuti.leave_attachments
             (leave_request_id, uploaded_by, document_type, original_filename,
              storage_key, detected_mime, file_size, sha256)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [request.id, req.user.id, context.type.code, file.filename, file.key, file.mime, file.size, file.sha],
        )
      }
      await client.query(
        `INSERT INTO cuti.leave_request_events
           (leave_request_id, event_type, from_status, to_status, description,
            actor_user_id, actor_role_code)
         VALUES ($1, 'CREATED', NULL, 'DRAFT', 'Pengajuan dibuat sebagai draf.', $2, 'EMPLOYEE')`,
        [request.id, req.user.id],
      )

      if (submit) {
        await submitLeaveRequest(client, req, request, context, workingDays)
      }

      await client.query('COMMIT')
      committed = true
      res.status(201).json({
        request: {
          id: request.id,
          requestNumber,
          status: submit ? 'SUBMITTED' : 'DRAFT',
          endDate: context.endDate,
          workingDays,
        },
      })
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
      if (!committed) {
        await Promise.all(savedFiles.map((file) => unlink(file).catch(() => undefined)))
      }
    }
  }))
}
