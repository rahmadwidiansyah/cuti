import { unlink } from 'node:fs/promises'
import { HttpError, calculateUsedWorkingDays, canAdminCancel, canEmployeeWithdraw } from '../cancellation.js'
import { sanitizeFilename } from '../file-validation.js'

// Route detail pengajuan dan lampiran. Dipindah verbatim dari index.js.
export function registerRequestDetail(app, { pool, requireAuth, asyncRoute, positiveId, requireEmployee, canReadRequest, safeStoragePath, hasRole, hash }) {
  app.get('/api/requests/:id', requireAuth, asyncRoute(async (req, res) => {
    const requestId = positiveId(req.params.id, 'ID pengajuan')
    const requestResult = await pool.query(
      `SELECT r.*, lt.name AS leave_type_name, lt.code AS leave_type_code, e.user_id AS employee_user_id,
              a.unit_name AS current_unit_name
       FROM cuti.leave_requests r
       JOIN cuti.leave_types lt ON lt.id = r.leave_type_id
       JOIN cuti.employees e ON e.id = r.employee_id
       LEFT JOIN cuti.v_employee_current_assignment a ON a.employee_id = e.id
       WHERE r.id = $1`,
      [requestId],
    )
    const request = requestResult.rows[0]
    if (!request || !(await canReadRequest(req.user, request))) {
      throw new HttpError(404, 'Pengajuan tidak ditemukan dalam lingkup akses Anda.')
    }
    const [days, events, stages, attachments, activeStage, cancellation] = await Promise.all([
      pool.query(
        `SELECT leave_date::text, day_index, day_class, is_counted, note
         FROM cuti.leave_request_days
         WHERE leave_request_id = $1 ORDER BY leave_date`,
        [request.id],
      ),
      pool.query(
        `SELECT ev.event_type, ev.from_status, ev.to_status, ev.stage_code,
                ev.description, ev.created_at, u.full_name AS actor_name
         FROM cuti.leave_request_events ev
         LEFT JOIN cuti.users u ON u.id = ev.actor_user_id
         WHERE ev.leave_request_id = $1
         ORDER BY ev.created_at, ev.id`,
        [request.id],
      ),
      pool.query(
        `SELECT stage_code, role_code, status, due_at, activated_at, completed_at
         FROM cuti.leave_request_stages
         WHERE leave_request_id = $1 AND attempt_no = (
           SELECT max(attempt_no) FROM cuti.leave_request_stages WHERE leave_request_id = $1
         )
         ORDER BY step_no`,
        [request.id],
      ),
      pool.query(
        `SELECT id, document_type, original_filename, detected_mime, file_size,
                status, scan_status, uploaded_at
         FROM cuti.leave_attachments
         WHERE leave_request_id = $1 AND deleted_at IS NULL
         ORDER BY uploaded_at`,
        [request.id],
      ),
      pool.query(
        `SELECT id, role_code, stage_code, unit_scope, decision_mode, assignee_user_id
         FROM cuti.leave_request_stages
         WHERE leave_request_id = $1 AND status = 'ACTIVE'
         LIMIT 1`,
        [request.id],
      ),
      pool.query(
        `SELECT lc.id, lc.cancellation_source, lc.reason, lc.effective_date,
                lc.approved_days, lc.used_days, lc.used_days_source, lc.restored_days,
                lc.balance_before, lc.balance_after, lc.notes, lc.cancelled_at,
                u.full_name AS processed_by_name
         FROM cuti.leave_cancellations lc
         LEFT JOIN cuti.users u ON u.id = lc.processed_by_user_id
         WHERE lc.leave_request_id = $1
         LIMIT 1`,
        [request.id],
      ),
    ])

    const requestWithStages = { ...request, stages: stages.rows }
    const withdrawCheck = canEmployeeWithdraw(requestWithStages, req.user.id)
    const cancelCheck = canAdminCancel(requestWithStages, req.user)

    const todayStr = new Date().toISOString().slice(0, 10)
    const usedDaysNow = calculateUsedWorkingDays(days.rows, todayStr)
    const approvedWorkingDays = Number(request.approved_working_days || request.requested_working_days)
    const maxRestorableDaysNow = Math.max(0, approvedWorkingDays - usedDaysNow)

    const canAct = activeStage.rows[0]
      && hasRole(req.user, activeStage.rows[0].role_code)
      && (!activeStage.rows[0].assignee_user_id
        || String(activeStage.rows[0].assignee_user_id) === String(req.user.id))
      && String(request.employee_id) !== String(req.user.employee?.id || '')
    // Semua peran persetujuan (ADMIN, HR_ANALYST, KASUBAG, KEPSTA, PPK) boleh lihat identitas lengkap
    const isApprovalRole = hasRole(req.user, 'ADMIN') || hasRole(req.user, 'HR_ANALYST') || hasRole(req.user, 'KASUBAG') || hasRole(req.user, 'KEPSTA') || hasRole(req.user, 'PPK')
    const isOwner = String(request.employee_id) === String(req.user.employee?.id || '')
    const revealContact = isApprovalRole || isOwner
    const balanceResult = await pool.query(
      `SELECT available_days FROM cuti.v_leave_balance_summary
       WHERE employee_id = $1 AND deducts_annual_balance
         AND period_year = extract(year FROM current_date)::smallint
       LIMIT 1`,
      [request.employee_id],
    )
    const signaturesResult = await pool.query(
      `SELECT signer_role_code, signer_name, signer_position_name,
              signature_image_hash, signed_at
       FROM cuti.document_signatures
       WHERE leave_request_id = $1
       ORDER BY signed_at`,
      [request.id],
    )
    const normalizedDecision = request.status === 'APPROVED' ? 'APPROVED'
      : request.status === 'REJECTED' ? 'REJECTED'
      : request.decision || null
    res.json({
      request: {
        id: request.id,
        requestNumber: request.request_number,
        status: request.status,
        decision: normalizedDecision,
        employeeName: request.employee_name,
        employeeCategory: request.employee_category,
        // NIK/NIP tidak disensor di manapun
        identity: request.employee_identity_number,
        employeeUnitName: request.employee_unit_name || request.current_unit_name,
        employeePositionName: request.employee_position_name,
        leaveTypeName: request.leave_type_name,
        leaveTypeCode: request.leave_type_code,
        startDate: request.start_date,
        endDate: request.end_date,
        workingDays: request.requested_working_days,
        approvedDays: request.approved_working_days || request.requested_working_days,
        availableDays: balanceResult.rows[0]?.available_days ?? null,
        reason: request.reason,
        // Telepon & alamat: terlihat untuk peran persetujuan dan pemilik
        address: revealContact ? request.address_during_leave : null,
        phone: revealContact ? request.phone : null,
        submittedAt: request.submitted_at,
        days: days.rows,
        events: events.rows,
        stages: stages.rows,
        attachments: attachments.rows,
        activeStage: activeStage.rows[0] || null,
        canAct: Boolean(canAct),
        hasSignature: req.user.hasSignature,
        canEditDraft: ['DRAFT', 'RETURNED_FOR_REVISION'].includes(request.status)
          && !!req.user.employee
          && String(request.employee_id) === String(req.user.employee.id),
        canWithdraw: withdrawCheck.allowed,
        withdrawReason: withdrawCheck.reason || null,
        canCancel: cancelCheck.allowed,
        cancelReason: cancelCheck.reason || null,
        cancellation: cancellation.rows[0] || null,
        cancellationCalculation: (cancelCheck.allowed && request.status === 'APPROVED') ? {
          approvedDays: approvedWorkingDays,
          usedDays: usedDaysNow,
          maxRestorableDays: maxRestorableDaysNow,
        } : null,
        signatures: signaturesResult.rows.map((row) => ({
          roleCode: row.signer_role_code,
          name: row.signer_name,
          position: row.signer_position_name,
          hash: row.signature_image_hash,
          signedAt: row.signed_at,
        })),
      },
    })
  }))

  app.get('/api/attachments/:id', requireAuth, asyncRoute(async (req, res) => {
    const attachmentId = positiveId(req.params.id, 'Lampiran')
    const result = await pool.query(
      `SELECT a.storage_key, a.original_filename, a.detected_mime, r.id,
              r.employee_id, r.employee_category, r.employee_unit_id
       FROM cuti.leave_attachments a
       JOIN cuti.leave_requests r ON r.id = a.leave_request_id
       WHERE a.id = $1 AND a.deleted_at IS NULL`,
      [attachmentId],
    )
    const attachment = result.rows[0]
    if (!attachment || !(await canReadRequest(req.user, attachment))) {
      throw new HttpError(404, 'Lampiran tidak ditemukan.')
    }
    const inline = req.query.mode === 'inline'
    // Nama file disanitasi sekali lagi saat dipakai di header (pertahanan berlapis).
    const safeName = sanitizeFilename(attachment.original_filename).replaceAll('"', '')
    res.type(attachment.detected_mime)
    res.setHeader('X-Content-Type-Options', 'nosniff')
    if (inline) {
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox")
    }
    res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${safeName}"`)
    res.sendFile(safeStoragePath(attachment.storage_key))
  }))

  // Hapus lampiran (soft delete). Hanya pemilik pengajuan yang masih berstatus DRAFT.
  app.delete('/api/attachments/:id', requireAuth, asyncRoute(async (req, res) => {
    requireEmployee(req.user)
    const attachmentId = positiveId(req.params.id, 'Lampiran')
    const reason = String(req.body?.reason || '').trim() || 'Dihapus pemilik saat menyunting draf.'
    const client = await pool.connect()
    let storageKey = null
    try {
      await client.query('BEGIN')
      const result = await client.query(
        `SELECT a.id, a.storage_key, a.leave_request_id, r.employee_id, r.status
         FROM cuti.leave_attachments a
         JOIN cuti.leave_requests r ON r.id = a.leave_request_id
         WHERE a.id = $1 AND a.deleted_at IS NULL FOR UPDATE OF a`,
        [attachmentId],
      )
      const attachment = result.rows[0]
      if (!attachment) throw new HttpError(404, 'Lampiran tidak ditemukan.')
      if (String(attachment.employee_id) !== String(req.user.employee.id)) {
        throw new HttpError(403, 'Anda hanya dapat menghapus lampiran pengajuan Anda sendiri.')
      }
      if (String(attachment.status) !== 'DRAFT') {
        throw new HttpError(409, 'Lampiran hanya dapat dihapus saat pengajuan masih berstatus draf.')
      }
      await client.query(
        `UPDATE cuti.leave_attachments
         SET deleted_at = now(), deleted_by = $2, deletion_reason = $3
         WHERE id = $1`,
        [attachmentId, req.user.id, reason],
      )
      await client.query(
        `INSERT INTO cuti.leave_request_events
           (leave_request_id, event_type, from_status, to_status, description, actor_user_id, actor_role_code)
         VALUES ($1, 'ATTACHMENT_REMOVED', 'DRAFT', 'DRAFT', $2, $3, 'EMPLOYEE')`,
        [attachment.leave_request_id, `Lampiran dihapus: ${reason}`, req.user.id],
      )
      await client.query('COMMIT')
      storageKey = attachment.storage_key
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
    if (storageKey) await unlink(safeStoragePath(storageKey)).catch(() => undefined)
    res.json({ ok: true })
  }))
}
