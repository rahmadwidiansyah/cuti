import crypto from 'node:crypto'
import { mkdir, readFile, writeFile, unlink } from 'node:fs/promises'
import path from 'node:path'
import { HttpError } from '../cancellation.js'
import { generateLeavePdf, DOCUMENT_TEMPLATE_VERSION } from '../document-pdf.js'
import { sanitizeFilename } from '../file-validation.js'

// Route dokumen cuti: pratinjau, unduh PDF, dan verifikasi QR/token. Dipindah verbatim dari index.js.
export function registerDocuments(app, { pool, requireAuth, asyncRoute, positiveId, optionalId, requireAdmin, transaction, writeAudit, guardHeavyExport, canReadRequest, loadDocumentData, settingValue, signatureImageLoader, attachmentFileLoader, safeStoragePath, hash }) {
  app.get('/api/requests/:id/preview-document', requireAuth, guardHeavyExport, asyncRoute(async (req, res) => {
    const requestId = positiveId(req.params.id, 'ID pengajuan')
    const result = await transaction(async (client) => {
      const document = await loadDocumentData(client, requestId)
      if (!(await canReadRequest(req.user, document.request))) {
        throw new HttpError(404, 'Pengajuan tidak ditemukan dalam lingkup akses Anda.')
      }
      const pdf = await generateLeavePdf({
        request: document.request,
        approvals: document.approvals,
        signatures: document.signatures,
        balances: document.balances,
        employeeSignature: document.employeeSignature,
        letterNumber: document.request.letter_number || '',
        previewMode: true,
        signatureImageLoader,
        attachments: document.attachments,
        attachmentLoader: attachmentFileLoader,
      })
      return { pdf, request: document.request }
    })
    const previewName = sanitizeFilename(`Pratinjau-${result.request.request_number}.pdf`)
    res.setHeader('Content-Type', 'application/pdf')
    res.setHeader('Content-Disposition', `inline; filename="${previewName}"`)
    // Pratinjau selalu dibuat ulang; jangan biarkan browser memakai PDF lama.
    res.setHeader('Cache-Control', 'no-store, max-age=0')
    res.send(result.pdf)
  }))

  app.get('/api/requests/:id/pdf', requireAuth, guardHeavyExport, asyncRoute(async (req, res) => {
    const requestId = positiveId(req.params.id, 'ID pengajuan')
    const result = await transaction(async (client) => {
      const document = await loadDocumentData(client, requestId)
      if (!(await canReadRequest(req.user, document.request))) {
        throw new HttpError(404, 'Pengajuan tidak ditemukan dalam lingkup akses Anda.')
      }
      const request = document.request
      if (String(request.status) !== 'APPROVED') {
        throw new HttpError(409, 'PDF final hanya tersedia untuk pengajuan yang disetujui.')
      }
      const required = [request.employee_identity_number, request.reason, request.address_during_leave, request.phone, request.leave_type_name]
      if (required.some((value) => !value || !String(value).trim())) {
        throw new HttpError(400, 'Data wajib belum lengkap. PDF final tidak dapat dibuat.')
      }

      const existing = await client.query(
        `SELECT id, storage_key, mime_type, source_hash FROM cuti.documents
         WHERE leave_request_id = $1 AND document_type = 'FORM_FINAL' AND is_final`,
        [request.id],
      )
      if (existing.rowCount && existing.rows[0].source_hash === document.sourceHash) {
        return {
          pdf: await readFile(safeStoragePath(existing.rows[0].storage_key)),
          request,
          reused: true,
        }
      }
      if (existing.rowCount) {
        const stale = existing.rows[0]
        await client.query(`DELETE FROM cuti.documents WHERE id = $1`, [stale.id])
        await unlink(safeStoragePath(stale.storage_key)).catch(() => {})
        await client.query(
          `INSERT INTO cuti.leave_request_events
             (leave_request_id, event_type, from_status, to_status, description, actor_user_id, actor_role_code, payload)
           VALUES ($1,'DOCUMENT_GENERATED','APPROVED','APPROVED',$2,$3,'ADMIN',$4::jsonb)`,
          [request.id, 'Template formulir diperbarui; PDF final dibuat ulang.', req.user.id,
            JSON.stringify({ previousDocumentId: stale.id, templateVersion: DOCUMENT_TEMPLATE_VERSION })],
        )
      }

      let letterNumber = request.letter_number
      if (!letterNumber) {
        const pattern = await settingValue(client, 'document.letter_number_pattern', '{SEQ}/{UNIT}/{YYYY}')
        const unitCodeResult = await client.query(
          `SELECT code FROM cuti.organizational_units WHERE id = $1`,
          [request.employee_unit_id],
        )
        letterNumber = (
          await client.query(
            `SELECT cuti.fn_next_document_number($1::bigint, $2::varchar, $3::smallint, 'LETTER_NUMBER', $4::varchar) AS number`,
            [request.employee_unit_id, unitCodeResult.rows[0]?.code || null, Number(String(request.start_date_text).slice(0, 4)), pattern],
          )
        ).rows[0].number
        await client.query(
          `UPDATE cuti.leave_requests
           SET letter_number = $2, letter_number_year = $3, letter_unit_id = $4, updated_at = now()
           WHERE id = $1`,
          [request.id, letterNumber, Number(String(request.start_date_text).slice(0, 4)), request.employee_unit_id],
        )
        await client.query(
          `INSERT INTO cuti.leave_request_events
             (leave_request_id, event_type, from_status, to_status, description, actor_user_id, actor_role_code, payload)
           VALUES ($1,'LETTER_NUMBER_CHANGED','APPROVED','APPROVED',$2,$3,'ADMIN',$4::jsonb)`,
          [request.id, `Nomor surat dibuat: ${letterNumber}`, req.user.id, JSON.stringify({ letterNumber })],
        )
      }

      const token = crypto.randomBytes(24).toString('hex')
      const pdf = await generateLeavePdf({
        request: { ...request, letter_number: letterNumber },
        approvals: document.approvals,
        signatures: document.signatures,
        balances: document.balances,
        employeeSignature: document.employeeSignature,
        letterNumber,
        previewMode: false,
        signatureImageLoader,
        attachments: document.attachments,
        attachmentLoader: attachmentFileLoader,
      })
      const storageKey = `documents/${token}.pdf`
      const target = safeStoragePath(storageKey)
      await mkdir(path.dirname(target), { recursive: true })
      await writeFile(target, pdf, { flag: 'wx' })
      const pdfHash = hash(pdf)
      const inserted = await client.query(
        `INSERT INTO cuti.documents (
           leave_request_id, document_type, version, storage_key, original_filename,
           mime_type, file_size, sha256, source_hash, verification_token,
           is_final, generated_by
         ) VALUES ($1,'FORM_FINAL',1,$2,$3,'application/pdf',$4,$5,$6,$7,true,$8)
         RETURNING id`,
        [
          request.id,
          storageKey,
          `Formulir-Cuti-${request.request_number}.pdf`,
          pdf.length,
          pdfHash,
          document.sourceHash,
          token,
          req.user.id,
        ],
      )
      await client.query(
        `INSERT INTO cuti.leave_request_events
           (leave_request_id, event_type, from_status, to_status, description, actor_user_id, actor_role_code, payload)
         VALUES ($1,'DOCUMENT_GENERATED','APPROVED','APPROVED','PDF final dan QR verifikasi dibuat.',$2,'ADMIN',$3::jsonb)`,
        [request.id, req.user.id, JSON.stringify({ documentId: inserted.rows[0].id, sha256: pdfHash, sourceHash: document.sourceHash })],
      )
      await writeAudit(client, req, 'DOCUMENT_GENERATED', 'DOCUMENT', inserted.rows[0].id, null, {
        requestNumber: request.request_number,
        letterNumber,
        sha256: pdfHash,
        sourceHash: document.sourceHash,
      })
      return { pdf, request: { ...request, letter_number: letterNumber }, reused: false }
    })
    const finalName = sanitizeFilename(`Formulir-Cuti-${result.request.request_number}.pdf`)
    res.setHeader('Content-Type', 'application/pdf')
    res.setHeader('Content-Disposition', `attachment; filename="${finalName}"`)
    res.send(result.pdf)
  }))

  app.get('/api/verify/:token', requireAuth, asyncRoute(async (req, res) => {
    const token = String(req.params.token || '').trim()
    if (!/^[0-9a-f]{16,128}$/i.test(token)) {
      throw new HttpError(400, 'Token verifikasi tidak valid.')
    }
    const result = await pool.query(
      `SELECT * FROM cuti.v_document_verification WHERE verification_token = $1`,
      [token],
    )
    const document = result.rows[0]
    if (!document) throw new HttpError(404, 'Dokumen verifikasi tidak ditemukan.')
    const signatures = await pool.query(
      `SELECT signer_role_code, signer_name, signer_identity_number,
              signed_payload ->> 'decision' AS decision, signed_at
       FROM cuti.document_signatures
       WHERE leave_request_id = $1
       ORDER BY signed_at`,
      [document.leave_request_id],
    )
    res.json({
      document: {
        requestNumber: document.request_number,
        letterNumber: document.letter_number,
        requestStatus: document.request_status,
        employeeName: document.employee_name,
        employeeIdentityNumber: document.employee_identity_number,
        employeeCategory: document.employee_category,
        startDate: document.start_date,
        endDate: document.end_date,
        workingDays: document.requested_working_days,
        sha256: document.sha256,
        sourceHash: document.source_hash,
        isFinal: document.is_final,
        generatedAt: document.generated_at,
      },
      signatures: signatures.rows,
    })
  }))

  // ============================================================
  // REPORTS & EXPORTS
  // ============================================================
}
