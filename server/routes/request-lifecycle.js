import crypto from 'node:crypto'
import { HttpError, withdrawLeaveRequest, cancelLeaveRequest } from '../cancellation.js'
import { notifyRequestLifecycle } from '../notifications.js'
import { advanceToNextStage, ensureActiveStage } from '../approval-stages.js'

// Route lifecycle pengajuan: withdraw, cancel, dan action reviewer. Dipindah verbatim dari index.js.
export function registerRequestLifecycle(app, { pool, requireAuth, asyncRoute, positiveId, optionalId, requireAdmin, hasRole, transaction, writeAudit, parseDate, canReadRequest, hash }) {
  app.post('/api/requests/:id/withdraw', requireAuth, asyncRoute(async (req, res) => {
    const requestId = positiveId(req.params.id, 'ID pengajuan')
    const result = await transaction(async (client) => {
      return await withdrawLeaveRequest(client, req.user, requestId, req.body?.reason, {
        ip: req.ip,
        userAgent: req.get('user-agent'),
      })
    })
    res.json(result)
  }))

  app.post('/api/requests/:id/cancel', requireAuth, asyncRoute(async (req, res) => {
    const requestId = positiveId(req.params.id, 'ID pengajuan')
    const result = await transaction(async (client) => {
      return await cancelLeaveRequest(client, req.user, requestId, req.body || {}, {
        ip: req.ip,
        userAgent: req.get('user-agent'),
      })
    })
    res.json(result)
  }))

  app.post('/api/requests/:id/action', requireAuth, asyncRoute(async (req, res) => {
    const requestId = positiveId(req.params.id, 'ID pengajuan')
    const action = String(req.body?.action || '')
    const decision = req.body?.decision ? String(req.body.decision) : null
    const notes = String(req.body?.notes || '').trim()
    const allowedActions = ['VERIFY', 'PERTIMBANGAN', 'FORWARD', 'DECIDE', 'RETURN']
    if (!allowedActions.includes(action)) throw new HttpError(400, 'Aksi tidak dikenali.')
    if ((action === 'RETURN' || decision === 'REJECTED') && notes.length < 10) {
      throw new HttpError(400, 'Catatan wajib diisi, minimal 10 karakter.')
    }

    const result = await transaction(async (client) => {
      const requestResult = await client.query(
        `SELECT * FROM cuti.leave_requests WHERE id = $1 FOR UPDATE`,
        [requestId],
      )
      const request = requestResult.rows[0]
      if (!request || !(await canReadRequest(req.user, request))) {
        throw new HttpError(404, 'Pengajuan tidak ditemukan dalam lingkup akses Anda.')
      }
      if (String(request.employee_id) === String(req.user.employee?.id || '')) {
        throw new HttpError(403, 'Pengajuan milik sendiri tidak dapat diproses.')
      }
      const stage = await ensureActiveStage(client, request)
      if (!stage || !hasRole(req.user, stage.role_code)) {
        throw new HttpError(409, 'Tahap ini sudah berubah atau bukan kewenangan role Anda.')
      }
      if (stage.assignee_user_id && String(stage.assignee_user_id) !== String(req.user.id)) {
        throw new HttpError(403, 'Tahap ini ditugaskan kepada petugas lain.')
      }

      let targetStatus
      let signatureId = null
      let nextStageInfo = null
      const signedActions = ['PERTIMBANGAN', 'FORWARD', 'DECIDE']
      if (signedActions.includes(action)) {
        if (!req.user.hasSignature) throw new HttpError(400, 'Simpan tanda tangan internal sebelum memproses.')
        const userSignatureResult = await client.query(
          `SELECT id, sha256 FROM cuti.user_signatures
           WHERE user_id = $1 AND is_active FOR UPDATE`,
          [req.user.id],
        )
        const userSignature = userSignatureResult.rows[0]
        if (!userSignature) throw new HttpError(400, 'Simpan tanda tangan internal sebelum memproses.')
        if (action === 'PERTIMBANGAN' && stage.role_code !== 'HR_ANALYST') {
          throw new HttpError(403, 'Aksi pertimbangan hanya tersedia untuk Analis SDM.')
        }
        if (action === 'FORWARD' && !(stage.role_code === 'KASUBAG' && stage.decision_mode === 'FORWARD')) {
          throw new HttpError(403, 'Aksi penerusan tidak tersedia pada tahap ini.')
        }
        if (action === 'DECIDE' && stage.decision_mode !== 'FINAL') {
          throw new HttpError(403, 'Tahap ini bukan tahap keputusan akhir.')
        }
        if (action === 'DECIDE' && !['APPROVED', 'REJECTED'].includes(decision)) {
          throw new HttpError(400, 'Pilih setuju atau tidak setuju.')
        }
        const payload = {
          requestNumber: request.request_number,
          stageCode: stage.stage_code,
          action,
          decision,
          actorUserId: req.user.id,
          signedAt: new Date().toISOString(),
        }
        const documentHash = hash(JSON.stringify({
          requestNumber: request.request_number,
          startDate: request.start_date,
          endDate: request.end_date,
          reason: request.reason,
        }))
        const signatureHash = hash(`${documentHash}:${userSignature.sha256}:${JSON.stringify(payload)}`)
        const signed = await client.query(
          `INSERT INTO cuti.document_signatures (
             leave_request_id, leave_request_stage_id, signer_user_id,
             signer_role_code, signer_name, signer_identity_number,
             signer_position_name, user_signature_id, signature_image_hash,
             document_hash, signature_hash, signed_payload
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb)
           RETURNING id`,
          [
            request.id,
            stage.id,
            req.user.id,
            stage.role_code,
            req.user.fullName,
            req.user.employee?.nip || req.user.employee?.nik || null,
            req.user.employee?.position_name || null,
            userSignature.id,
            userSignature.sha256,
            documentHash,
            signatureHash,
            JSON.stringify(payload),
          ],
        )
        signatureId = signed.rows[0].id
      }

      if (action === 'VERIFY') {
        if (stage.role_code !== 'ADMIN') throw new HttpError(403, 'Verifikasi hanya tersedia untuk Admin.')
        if (request.status === 'SUBMITTED') {
          await client.query(`UPDATE cuti.leave_requests SET status = 'ADMIN_REVIEW', updated_at = now() WHERE id = $1`, [request.id])
        }
        await client.query(`UPDATE cuti.leave_requests SET status = 'ADMIN_VERIFIED', updated_at = now() WHERE id = $1`, [request.id])
        const next = await advanceToNextStage(client, request, stage)
        if (!next) throw new HttpError(409, 'Tahap berikutnya belum diatur.')
        nextStageInfo = next
        targetStatus = next.stageCode
        await client.query(`UPDATE cuti.leave_requests SET status = $2, updated_at = now() WHERE id = $1`, [request.id, targetStatus])
        await client.query(
          `UPDATE cuti.leave_request_stages
           SET status = 'COMPLETED', completed_at = now(), updated_at = now()
           WHERE id = $1`,
          [stage.id],
        )
      } else if (action === 'RETURN') {
        if (!hasRole(req.user, stage.role_code)) throw new HttpError(403, 'Aksi pengembalian tidak diizinkan.')
        if (stage.role_code === 'ADMIN' && request.status === 'SUBMITTED') {
          await client.query(`UPDATE cuti.leave_requests SET status = 'ADMIN_REVIEW', updated_at = now() WHERE id = $1`, [request.id])
        }
        targetStatus = 'RETURNED_FOR_REVISION'
        await client.query(
          `UPDATE cuti.leave_requests SET status = $2, updated_at = now() WHERE id = $1`,
          [request.id, targetStatus],
        )
        if (request.is_annual_leave) {
          const balance = await client.query(
            `SELECT id FROM cuti.leave_balances
             WHERE employee_id = $1 AND leave_type_id = $2 AND period_year = $3
             FOR UPDATE`,
            [request.employee_id, request.leave_type_id, request.balance_period_year],
          )
          if (!balance.rowCount) {
            throw new HttpError(409, 'Saldo cuti tahunan pegawai tidak ditemukan untuk tahun berjalan.')
          }
          await client.query(
            `INSERT INTO cuti.leave_balance_transactions (
               balance_id, leave_request_id, transaction_type, reserved_delta,
               reason, created_by_user_id, idempotency_key
             ) VALUES ($1,$2,'RELEASE',$3,'Reservasi dilepas saat pengajuan dikembalikan',$4,$5)`,
            [balance.rows[0].id, request.id, -Number(request.requested_working_days), req.user.id, `RELEASE:${request.id}:${stage.attempt_no}`],
          )
        }
        await client.query(
          `UPDATE cuti.leave_request_stages SET status = 'RETURNED', completed_at = now(), updated_at = now()
           WHERE id = $1`,
          [stage.id],
        )
        await client.query(
          `UPDATE cuti.leave_request_stages SET status = 'CANCELLED', updated_at = now()
           WHERE leave_request_id = $1 AND attempt_no = $2 AND status = 'PENDING'`,
          [request.id, stage.attempt_no],
        )
      } else {
        if (action === 'PERTIMBANGAN' && stage.role_code !== 'HR_ANALYST') {
          throw new HttpError(403, 'Pertimbangan hanya tersedia untuk Analis SDM.')
        }
        const next = await advanceToNextStage(client, request, stage)
        if (action === 'FORWARD' && !next) {
          throw new HttpError(409, 'Tahap penerusan berikutnya belum diatur.')
        }
        if (action === 'PERTIMBANGAN' || action === 'FORWARD') {
          if (!next) throw new HttpError(409, 'Tahap berikutnya belum diatur.')
          nextStageInfo = next
          targetStatus = next.stageCode
          await client.query(
            `UPDATE cuti.leave_requests SET status = $2, updated_at = now() WHERE id = $1`,
            [request.id, targetStatus],
          )
          await client.query(
            `UPDATE cuti.leave_request_stages
             SET status = 'COMPLETED', completed_at = now(), updated_at = now()
             WHERE id = $1`,
            [stage.id],
          )
        } else if (action === 'DECIDE') {
          targetStatus = decision
          await client.query(
            `UPDATE cuti.leave_requests
             SET status = $2, decision = $3, decided_at = now(),
                 approved_working_days = CASE WHEN $3::varchar = 'APPROVED' THEN requested_working_days END,
                 updated_at = now()
             WHERE id = $1`,
            [request.id, decision, decision],
          )
          if (request.is_annual_leave) {
            const balance = await client.query(
              `SELECT id FROM cuti.leave_balances
               WHERE employee_id = $1 AND leave_type_id = $2 AND period_year = $3
               FOR UPDATE`,
              [request.employee_id, request.leave_type_id, request.balance_period_year],
            )
            if (!balance.rowCount) {
              throw new HttpError(409, 'Saldo cuti tahunan pegawai tidak ditemukan untuk tahun berjalan.')
            }
            const approved = decision === 'APPROVED'
            await client.query(
              `INSERT INTO cuti.leave_balance_transactions (
                 balance_id, leave_request_id, transaction_type, used_delta, reserved_delta,
                 reason, created_by_user_id, idempotency_key
               ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
              [
                balance.rows[0].id,
                request.id,
                approved ? 'CONSUMPTION' : 'RELEASE',
                approved ? Number(request.requested_working_days) : 0,
                -Number(request.requested_working_days),
                approved ? 'Pemakaian cuti disetujui' : 'Reservasi dilepas setelah penolakan',
                req.user.id,
                `${approved ? 'CONSUME' : 'RELEASE'}:${request.id}:${stage.attempt_no}`,
              ],
            )
          }
          await client.query(
            `UPDATE cuti.leave_request_stages
             SET status = 'COMPLETED', completed_at = now(), updated_at = now()
             WHERE id = $1`,
            [stage.id],
          )
        } else {
          throw new HttpError(400, 'Aksi tidak sesuai dengan tahap aktif.')
        }
      }

      await client.query(
        `INSERT INTO cuti.leave_approvals (
           leave_request_id, stage_id, attempt_no, step_no, stage_code,
           action, actor_user_id, actor_role_code, actor_name,
           actor_identity_number, actor_position_name, decision, notes,
           status_before, status_after, signature_id, idempotency_key
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
        [
          request.id, stage.id, stage.attempt_no, stage.step_no, stage.stage_code,
          action, req.user.id, stage.role_code, req.user.fullName,
          req.user.employee?.nip || req.user.employee?.nik || null,
          req.user.employee?.position_name || null,
          action === 'DECIDE' ? decision : null, notes || null,
          request.status, targetStatus, signatureId, crypto.randomUUID(),
        ],
      )
      await client.query(
        `INSERT INTO cuti.leave_request_events (
           leave_request_id, event_type, from_status, to_status, stage_code,
           description, actor_user_id, actor_role_code
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          request.id,
          action === 'VERIFY' ? 'VERIFIED'
            : action === 'RETURN' ? 'RETURNED'
              : action === 'PERTIMBANGAN' ? 'PERTIMBANGAN'
                : action === 'FORWARD' ? 'FORWARDED' : 'DECIDED',
          request.status,
          targetStatus,
          stage.stage_code,
          notes || `Aksi ${action} oleh ${req.user.fullName}.`,
          req.user.id,
          stage.role_code,
        ],
      )

      await writeAudit(client, req, `LEAVE_${action}_REQUEST`, 'LEAVE_REQUEST', request.id, { status: request.status }, { status: targetStatus, action, notes })

      const empUserRes = await client.query(
        `SELECT u.id AS employee_user_id FROM cuti.employees e JOIN cuti.users u ON u.id = e.user_id WHERE e.id = $1`,
        [request.employee_id],
      )
      const fullReq = {
        ...request,
        employee_user_id: empUserRes.rows[0]?.employee_user_id,
      }

      await notifyRequestLifecycle(client, {
        eventType: action,
        request: fullReq,
        actor: req.user,
        details: {
          decision,
          notes,
          nextRoleCode: nextStageInfo?.roleCode,
          nextStageCode: nextStageInfo?.stageCode,
        },
      })

      return { status: targetStatus }
    })
    res.json({ ok: true, status: result.status })
  }))
}
