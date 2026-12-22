import { HttpError } from '../cancellation.js'

// Route notifikasi pengguna. Dipindah verbatim dari index.js.
export function registerNotifications(app, { pool, requireAuth, asyncRoute, positiveId }) {
  app.get('/api/notifications', requireAuth, asyncRoute(async (req, res) => {
    const [itemsResult, countResult] = await Promise.all([
      pool.query(
        `SELECT id, leave_request_id, notification_type, title, body, action_url,
                severity, is_read, read_at, created_at
         FROM cuti.notifications
         WHERE user_id = $1
         ORDER BY created_at DESC
         LIMIT 50`,
        [req.user.id],
      ),
      pool.query(
        `SELECT count(*)::integer AS unread_count
         FROM cuti.notifications
         WHERE user_id = $1 AND NOT is_read`,
        [req.user.id],
      ),
    ])
    res.json({
      items: itemsResult.rows,
      unreadCount: countResult.rows[0]?.unread_count || 0,
    })
  }))

  app.post('/api/notifications/:id/read', requireAuth, asyncRoute(async (req, res) => {
    const notifId = positiveId(req.params.id, 'ID notifikasi')
    await pool.query(
      `UPDATE cuti.notifications
       SET is_read = true, read_at = now()
       WHERE id = $1 AND user_id = $2`,
      [notifId, req.user.id],
    )
    res.json({ ok: true })
  }))

  app.post('/api/notifications/read-all', requireAuth, asyncRoute(async (req, res) => {
    await pool.query(
      `UPDATE cuti.notifications
       SET is_read = true, read_at = now()
       WHERE user_id = $1 AND NOT is_read`,
      [req.user.id],
    )
    res.json({ ok: true })
  }))

  app.delete('/api/notifications/:id', requireAuth, asyncRoute(async (req, res) => {
    const notifId = positiveId(req.params.id, 'ID notifikasi')
    const result = await pool.query(
      `DELETE FROM cuti.notifications WHERE id = $1 AND user_id = $2`,
      [notifId, req.user.id],
    )
    if (!result.rowCount) throw new HttpError(404, 'Notifikasi tidak ditemukan.')
    res.json({ ok: true })
  }))

  app.delete('/api/notifications', requireAuth, asyncRoute(async (req, res) => {
    const result = await pool.query(
      `DELETE FROM cuti.notifications WHERE user_id = $1`,
      [req.user.id],
    )
    res.json({ ok: true, deleted: result.rowCount })
  }))
}
