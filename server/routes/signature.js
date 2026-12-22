import { mkdir, writeFile, unlink } from 'node:fs/promises'
import path from 'node:path'
import express from 'express'
import { validateUpload } from '../file-validation.js'

// Route unggah tanda tangan pengguna. Dipindah verbatim dari index.js.
export function registerSignature(app, { pool, requireAuth, asyncRoute, guardUpload, transaction, safeStoragePath }) {
  app.post('/api/signature', requireAuth, guardUpload, express.raw({ type: ['image/png', 'image/jpeg'], limit: '2mb' }), asyncRoute(async (req, res) => {
    // Validasi terpusat: magic bytes, ukuran, dimensi/piksel, polyglot.
    // Body raw tanpa nama ber-ekstensi: ekstensi diambil dari MIME terdeteksi (audit T2).
    const validated = await validateUpload(req.body, 'SIGNATURE', 'tanda-tangan', { allowMissingExtension: true })
    const key = validated.storageKey.replace(/^signatures\//, `signatures/${req.user.id}/`)
    const target = safeStoragePath(key)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, req.body, { flag: 'wx' })
    try {
      const signature = await transaction(async (client) => {
        await client.query(
          `UPDATE cuti.user_signatures
           SET is_active = false, revoked_at = now()
           WHERE user_id = $1 AND is_active`,
          [req.user.id],
        )
        const result = await client.query(
          `INSERT INTO cuti.user_signatures
             (user_id, storage_key, mime_type, file_size, sha256)
           VALUES ($1,$2,$3,$4,$5)
           RETURNING id`,
          [req.user.id, key, validated.mime, validated.size, validated.sha256],
        )
        return result.rows[0]
      })
      res.status(201).json({ id: signature.id, saved: true })
    } catch (error) {
      await unlink(target).catch(() => undefined)
      throw error
    }
  }))
}
