import { mkdir, readFile, writeFile, unlink } from 'node:fs/promises'
import path from 'node:path'
import { HttpError } from '../cancellation.js'
import { validateUpload, LIMITS } from '../file-validation.js'

// Route profil pengguna: data diri, avatar, dan tanda tangan tersimpan. Dipindah verbatim dari index.js.
export function registerProfile(app, { pool, requireAuth, asyncRoute, guardUpload, upload, safeStoragePath }) {
  app.get('/api/me/signature', requireAuth, asyncRoute(async (req, res) => {
    const result = await pool.query(
      `SELECT storage_key, mime_type FROM cuti.user_signatures
       WHERE user_id = $1 AND is_active ORDER BY created_at DESC LIMIT 1`,
      [req.user.id],
    )
    const signature = result.rows[0]
    if (!signature) throw new HttpError(404, 'Tanda tangan belum tersedia.')
    const file = await readFile(safeStoragePath(signature.storage_key)).catch(() => null)
    if (!file) throw new HttpError(404, 'Berkas tanda tangan tidak ditemukan.')
    res.type(signature.mime_type)
    res.send(file)
  }))

  // ------------------------------------------------------------
  // PROFIL PENGGUNA (foto profil). Tanda tangan tetap di /api/signature.
  // ------------------------------------------------------------

  // Data profil milik sendiri + status tanda tangan.
  app.get('/api/profile', requireAuth, asyncRoute(async (req, res) => {
    const [result, sig, userRow] = await Promise.all([
      pool.query(
        `SELECT p.avatar_mime, p.avatar_size, p.avatar_sha256, p.updated_at,
                (p.avatar_storage_key IS NOT NULL) AS has_avatar
         FROM cuti.user_profiles p WHERE p.user_id = $1`,
        [req.user.id],
      ),
      pool.query(
        `SELECT id, mime_type, file_size, created_at FROM cuti.user_signatures
         WHERE user_id = $1 AND is_active LIMIT 1`,
        [req.user.id],
      ),
      pool.query(`SELECT username, email, full_name FROM cuti.users WHERE id = $1`, [req.user.id]),
    ])
    const profile = result.rows[0] || { has_avatar: false }
    const u = userRow.rows[0] || {}
    res.json({
      user: {
        id: req.user.id,
        username: u.username || req.user.username,
        fullName: u.full_name || req.user.fullName,
        email: u.email || null,
        roles: (req.user.roles || []).map(r => r.code),
      },
      avatar: profile.has_avatar ? {
        mime: profile.avatar_mime,
        size: profile.avatar_size,
        sha256: profile.avatar_sha256,
        updatedAt: profile.updated_at,
      } : null,
      signature: sig.rows[0] || null,
      limits: {
        avatar: { maxBytes: LIMITS.AVATAR.maxBytes, maxEdge: LIMITS.AVATAR.maxEdge, mime: LIMITS.AVATAR.mime },
        signature: { maxBytes: LIMITS.SIGNATURE.maxBytes, maxEdge: LIMITS.SIGNATURE.maxEdge, mime: LIMITS.SIGNATURE.mime },
      },
    })
  }))

  // Ambil gambar avatar (publik untuk user terautentikasi, tapi hanya milik sendiri lewat /me).
  app.get('/api/profile/avatar', requireAuth, asyncRoute(async (req, res) => {
    const result = await pool.query(
      `SELECT avatar_storage_key, avatar_mime FROM cuti.user_profiles WHERE user_id = $1`,
      [req.user.id],
    )
    const row = result.rows[0]
    if (!row?.avatar_storage_key) {
      res.status(204).end()
      return
    }
    const file = await readFile(safeStoragePath(row.avatar_storage_key)).catch(() => null)
    if (!file) {
      res.status(204).end()
      return
    }
    res.type(row.avatar_mime)
    res.setHeader('Cache-Control', 'private, max-age=300')
    res.send(file)
  }))

  // Upload / ganti foto profil (multipart, tepat 1 file).
  app.post('/api/profile/avatar', requireAuth, guardUpload, upload.single('avatar'), asyncRoute(async (req, res) => {
    if (!req.file) throw new HttpError(400, 'Pilih file foto profil.')
    const validated = await validateUpload(req.file.buffer, 'AVATAR', req.file.originalname)
    const target = safeStoragePath(validated.storageKey)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, req.file.buffer, { flag: 'wx' })

    const client = await pool.connect()
    const old = []
    try {
      await client.query('BEGIN')
      const prev = await client.query(
        `SELECT avatar_storage_key FROM cuti.user_profiles WHERE user_id = $1 FOR UPDATE`,
        [req.user.id],
      )
      if (prev.rows[0]?.avatar_storage_key) old.push(prev.rows[0].avatar_storage_key)
      await client.query(
        `INSERT INTO cuti.user_profiles
           (user_id, avatar_storage_key, avatar_mime, avatar_size, avatar_sha256, updated_at)
         VALUES ($1,$2,$3,$4,$5, now())
         ON CONFLICT (user_id) DO UPDATE SET
           avatar_storage_key = EXCLUDED.avatar_storage_key,
           avatar_mime = EXCLUDED.avatar_mime,
           avatar_size = EXCLUDED.avatar_size,
           avatar_sha256 = EXCLUDED.avatar_sha256,
           updated_at = now()`,
        [req.user.id, validated.storageKey, validated.mime, validated.size, validated.sha256],
      )
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      await unlink(target).catch(() => undefined)
      throw error
    } finally {
      client.release()
    }
    for (const key of old) await unlink(safeStoragePath(key)).catch(() => undefined)
    res.status(201).json({ ok: true, avatar: { mime: validated.mime, size: validated.size } })
  }))

  // Hapus foto profil.
  app.delete('/api/profile/avatar', requireAuth, asyncRoute(async (req, res) => {
    const client = await pool.connect()
    let oldKey = null
    try {
      await client.query('BEGIN')
      const prev = await client.query(
        `SELECT avatar_storage_key FROM cuti.user_profiles WHERE user_id = $1 FOR UPDATE`,
        [req.user.id],
      )
      oldKey = prev.rows[0]?.avatar_storage_key || null
      await client.query(
        `UPDATE cuti.user_profiles
         SET avatar_storage_key = NULL, avatar_mime = NULL, avatar_size = NULL,
             avatar_sha256 = NULL, updated_at = now()
         WHERE user_id = $1`,
        [req.user.id],
      )
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
    if (oldKey) await unlink(safeStoragePath(oldKey)).catch(() => undefined)
    res.json({ ok: true })
  }))
}
