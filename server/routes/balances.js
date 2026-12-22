import crypto from 'node:crypto'
import { HttpError } from '../cancellation.js'

// Route admin saldo cuti pegawai. Helper saldo tetap di index.js (dipakai route lain), dipindah verbatim dari index.js.
export function registerBalances(app, { pool, requireAuth, asyncRoute, optionalId, positiveId, requireAdmin, transaction, writeAudit, balancePeriodYear, mapBalanceRow, buildBalanceFilters, loadBalanceLedger, employmentCategories }) {
  app.get('/api/admin/balances', requireAuth, asyncRoute(async (req, res) => {
    requireAdmin(req.user)
    const year = req.query.year === undefined || req.query.year === ''
      ? new Date().getFullYear()
      : balancePeriodYear(req.query.year)
    const values = []
    const add = (value) => {
      values.push(value)
      return `$${values.length}`
    }
    const where = buildBalanceFilters(req.query, add)
    const yearParam = add(year)
    const base = `
      FROM cuti.employees e
      LEFT JOIN cuti.v_employee_current_assignment a ON a.employee_id = e.id
      JOIN cuti.leave_types lt ON lt.code = 'ANNUAL'
      LEFT JOIN cuti.leave_balances b
        ON b.employee_id = e.id AND b.leave_type_id = lt.id AND b.period_year = ${yearParam}
      WHERE ${where}`
    const [summaryResult, rowsResult, unitsResult, yearsResult] = await Promise.all([
      pool.query(
        `SELECT count(*)::integer AS total,
                count(b.id)::integer AS with_balance,
                COALESCE(sum(b.allocated_days), 0)::integer AS allocated_days,
                COALESCE(sum(b.adjustment_days), 0)::integer AS adjustment_days,
                COALESCE(sum(b.carry_over_days), 0)::integer AS carry_over_days,
                COALESCE(sum(b.used_days), 0)::integer AS used_days,
                COALESCE(sum(b.reserved_days), 0)::integer AS reserved_days,
                COALESCE(sum(b.available_days), 0)::integer AS available_days
         ${base}`,
        values,
      ),
      pool.query(
        `SELECT e.id AS employee_id, e.full_name, e.nip, e.nik,
                e.employment_category, e.employment_status,
                a.organizational_unit_id AS unit_id, a.unit_name, a.position_name,
                b.id AS balance_id, b.period_year, b.allocated_days, b.adjustment_days,
                b.carry_over_days, b.used_days, b.reserved_days, b.available_days,
                (SELECT max(t.occurred_at)
                   FROM cuti.leave_balance_transactions t
                  WHERE t.balance_id = b.id AND t.transaction_type = 'ADJUSTMENT') AS last_adjustment_at
         ${base}
         ORDER BY e.full_name
         LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
        [...values, Math.min(Math.max(Number(req.query.limit) || 25, 1), 100), Math.max(Number(req.query.offset) || 0, 0)],
      ),
      pool.query(
        `SELECT id, name AS unit_name FROM cuti.organizational_units ORDER BY name`,
      ),
      pool.query(
        `SELECT DISTINCT period_year FROM cuti.leave_balances ORDER BY period_year DESC`,
      ),
    ])
    const summary = summaryResult.rows[0]
    const yearSet = new Set(yearsResult.rows.map((row) => Number(row.period_year)))
    yearSet.add(new Date().getFullYear())
    yearSet.add(new Date().getFullYear() + 1)
    yearSet.add(year)
    res.json({
      items: rowsResult.rows.map(mapBalanceRow),
      summary: {
        total: summary.total,
        withBalance: summary.with_balance,
        allocatedDays: summary.allocated_days,
        adjustmentDays: summary.adjustment_days,
        carryOverDays: summary.carry_over_days,
        usedDays: summary.used_days,
        reservedDays: summary.reserved_days,
        availableDays: summary.available_days,
      },
      units: unitsResult.rows,
      categories: employmentCategories,
      years: [...yearSet].sort((a, b) => b - a),
      periodYear: year,
    })
  }))

  app.get('/api/admin/balances/:employeeId', requireAuth, asyncRoute(async (req, res) => {
    requireAdmin(req.user)
    const employeeId = positiveId(req.params.employeeId, 'Pegawai')
    const year = req.query.year === undefined || req.query.year === ''
      ? new Date().getFullYear()
      : balancePeriodYear(req.query.year)
    const employeeResult = await pool.query(
      `SELECT e.id AS employee_id, e.full_name, e.nip, e.nik,
              e.employment_category, e.employment_status,
              a.organizational_unit_id AS unit_id, a.unit_name, a.position_name
       FROM cuti.employees e
       LEFT JOIN cuti.v_employee_current_assignment a ON a.employee_id = e.id
       WHERE e.id = $1 AND e.deleted_at IS NULL`,
      [employeeId],
    )
    if (!employeeResult.rowCount) throw new HttpError(404, 'Pegawai tidak ditemukan.')
    const balanceResult = await pool.query(
      `SELECT b.id AS balance_id, b.period_year, b.allocated_days, b.adjustment_days,
              b.carry_over_days, b.used_days, b.reserved_days, b.available_days
       FROM cuti.leave_balances b
       JOIN cuti.leave_types lt ON lt.id = b.leave_type_id
       WHERE b.employee_id = $1 AND lt.code = 'ANNUAL' AND b.period_year = $2`,
      [employeeId, year],
    )
    let ledger = []
    if (balanceResult.rowCount) {
      ledger = await loadBalanceLedger(balanceResult.rows[0].balance_id)
    }
    const employee = employeeResult.rows[0]
    const balance = balanceResult.rows[0]
    res.json({
      employee: {
        employeeId: employee.employee_id,
        fullName: employee.full_name,
        identity: employee.nip || employee.nik || '',
        category: employee.employment_category,
        employmentStatus: employee.employment_status,
        unitId: employee.unit_id,
        unitName: employee.unit_name,
        positionName: employee.position_name,
      },
      balance: balance ? mapBalanceRow({ ...balance, ...employee, identity: null, nip: employee.nip, nik: employee.nik }) : null,
      ledger,
      periodYear: year,
    })
  }))

  app.post('/api/admin/balances/:employeeId/allocation', requireAuth, asyncRoute(async (req, res) => {
    requireAdmin(req.user)
    const employeeId = positiveId(req.params.employeeId, 'Pegawai')
    const year = balancePeriodYear(req.body?.year)
    const days = Number(req.body?.days)
    if (!Number.isInteger(days) || days < 1 || days > 365) {
      throw new HttpError(400, 'Jumlah hari alokasi harus bilangan bulat antara 1 dan 365.')
    }
    const reason = String(req.body?.reason || '').trim() || 'Alokasi awal kuota cuti tahunan'
    if (reason.length > 500) throw new HttpError(400, 'Alasan maksimal 500 karakter.')
    const result = await transaction(async (client) => {
      const employee = await client.query(
        `SELECT id FROM cuti.employees WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
        [employeeId],
      )
      if (!employee.rowCount) throw new HttpError(404, 'Pegawai tidak ditemukan.')
      const type = await client.query(`SELECT id FROM cuti.leave_types WHERE code = 'ANNUAL' LIMIT 1`)
      if (!type.rowCount) throw new HttpError(409, 'Jenis cuti tahunan belum tersedia.')
      const existing = await client.query(
        `SELECT id FROM cuti.leave_balances
         WHERE employee_id = $1 AND leave_type_id = $2 AND period_year = $3 FOR UPDATE`,
        [employeeId, type.rows[0].id, year],
      )
      if (existing.rowCount) {
        throw new HttpError(409, 'Saldo periode ini sudah dialokasikan. Gunakan penyesuaian untuk mengubahnya.')
      }
      const allocated = await client.query(
        `SELECT cuti.fn_allocate_leave_balance($1, $2, $3, $4, $5, $6) AS balance_id`,
        [employeeId, type.rows[0].id, year, days, req.user.id, reason],
      )
      const balanceId = allocated.rows[0].balance_id
      await writeAudit(client, req, 'BALANCE_ALLOCATED', 'LEAVE_BALANCE', balanceId, null, {
        reason,
        employeeId,
        periodYear: year,
        allocatedDays: days,
      })
      const balance = await client.query(
        `SELECT id AS balance_id, period_year, allocated_days, adjustment_days,
                carry_over_days, used_days, reserved_days, available_days
         FROM cuti.leave_balances WHERE id = $1`,
        [balanceId],
      )
      return balance.rows[0]
    })
    res.status(201).json({
      ok: true,
      message: `Saldo cuti tahunan ${year} berhasil dialokasikan sebanyak ${days} hari.`,
      balance: {
        balanceId: result.balance_id,
        periodYear: result.period_year,
        allocatedDays: result.allocated_days,
        adjustmentDays: result.adjustment_days,
        carryOverDays: result.carry_over_days,
        usedDays: result.used_days,
        reservedDays: result.reserved_days,
        availableDays: result.available_days,
      },
    })
  }))

  app.post('/api/admin/balances/:employeeId/adjustment', requireAuth, asyncRoute(async (req, res) => {
    requireAdmin(req.user)
    const employeeId = positiveId(req.params.employeeId, 'Pegawai')
    const year = balancePeriodYear(req.body?.year)
    const deltaDays = Number(req.body?.deltaDays)
    if (!Number.isInteger(deltaDays) || deltaDays === 0) {
      throw new HttpError(400, 'Penyesuaian harus berupa bilangan bulat dan tidak boleh nol.')
    }
    if (Math.abs(deltaDays) > 365) {
      throw new HttpError(400, 'Penyesuaian maksimal 365 hari dalam satu transaksi.')
    }
    const reason = String(req.body?.reason || '').trim()
    if (reason.length < 10) throw new HttpError(400, 'Alasan penyesuaian wajib diisi, minimal 10 karakter.')
    if (reason.length > 500) throw new HttpError(400, 'Alasan maksimal 500 karakter.')
    const reference = String(req.body?.reference || '').trim().slice(0, 200) || null
    const requestedKey = String(req.body?.idempotencyKey || '').trim()
    const idempotencyKey = /^[A-Za-z0-9:_-]{8,120}$/.test(requestedKey)
      ? requestedKey
      : `ADJ:${employeeId}:${year}:${crypto.randomUUID()}`
    const result = await transaction(async (client) => {
      const type = await client.query(`SELECT id FROM cuti.leave_types WHERE code = 'ANNUAL' LIMIT 1`)
      if (!type.rowCount) throw new HttpError(409, 'Jenis cuti tahunan belum tersedia.')
      const balanceResult = await client.query(
        `SELECT id AS balance_id, period_year, allocated_days, adjustment_days,
                carry_over_days, used_days, reserved_days, available_days
         FROM cuti.leave_balances
         WHERE employee_id = $1 AND leave_type_id = $2 AND period_year = $3
         FOR UPDATE`,
        [employeeId, type.rows[0].id, year],
      )
      if (!balanceResult.rowCount) {
        throw new HttpError(409, 'Saldo tahunan periode ini belum dialokasikan. Alokasikan saldo terlebih dahulu.')
      }
      const before = balanceResult.rows[0]
      const availableAfter = Number(before.available_days) + deltaDays
      if (availableAfter < 0) {
        throw new HttpError(
          409,
          `Penyesuaian ditolak. Saldo tersedia ${before.available_days} hari tidak cukup untuk pengurangan ${Math.abs(deltaDays)} hari.`,
          { availableDays: Number(before.available_days), deltaDays, availableAfter },
        )
      }

      // Audit T4: (1) key klien yang sudah ada wajib cocok dengan payload —
      // ketidakcocokan ditolak 409, bukan diam-diam di-skip; (2) penyesuaian
      // identik (saldo, delta, alasan, referensi) dalam 60 detik dianggap
      // double-click/retry dan mengembalikan hasil tanpa menambah baris ledger.
      const existingByKey = await client.query(
        `SELECT t.id, t.adjustment_delta, t.reason, t.balance_id
         FROM cuti.leave_balance_transactions t
         WHERE t.idempotency_key = $1
         LIMIT 1`,
        [idempotencyKey],
      )
      if (existingByKey.rowCount) {
        const existing = existingByKey.rows[0]
        const samePayload = Number(existing.adjustment_delta) === deltaDays
          && String(existing.reason).trim() === reason
          && String(existing.balance_id) === String(before.balance_id)
        if (samePayload) {
          return { reused: true, balance: before, transactionId: existing.id }
        }
        throw new HttpError(
          409,
          'Idempotency key sudah dipakai untuk penyesuaian saldo yang berbeda. Gunakan key baru.',
        )
      }
      const recentDuplicate = await client.query(
        `SELECT t.id
         FROM cuti.leave_balance_transactions t
         WHERE t.balance_id = $1 AND t.transaction_type = 'ADJUSTMENT'
           AND t.adjustment_delta = $2 AND t.reason = $3
           AND COALESCE(t.metadata->>'reference', '') = $4
           AND t.occurred_at > now() - interval '60 seconds'
         LIMIT 1`,
        [before.balance_id, deltaDays, reason, reference || ''],
      )
      if (recentDuplicate.rowCount) {
        return { reused: true, balance: before, transactionId: recentDuplicate.rows[0].id }
      }

      const inserted = await client.query(
        `INSERT INTO cuti.leave_balance_transactions (
           balance_id, transaction_type, adjustment_delta, reason,
           created_by_user_id, idempotency_key, metadata
         ) VALUES ($1, 'ADJUSTMENT', $2, $3, $4, $5, $6::jsonb)
         ON CONFLICT (idempotency_key) DO NOTHING
         RETURNING id, occurred_at`,
        [
          before.balance_id,
          deltaDays,
          reason,
          req.user.id,
          idempotencyKey,
          JSON.stringify({
            reference,
            availableBefore: Number(before.available_days),
            availableAfter,
          }),
        ],
      )
      if (!inserted.rowCount) {
        // Konkurensi lintas-saldo dengan key sama: verifikasi payload pemenang.
        const winner = await client.query(
          `SELECT t.id, t.adjustment_delta, t.reason, t.balance_id
           FROM cuti.leave_balance_transactions t
           WHERE t.idempotency_key = $1
           LIMIT 1`,
          [idempotencyKey],
        )
        const winnerRow = winner.rows[0]
        const samePayload = winnerRow
          && Number(winnerRow.adjustment_delta) === deltaDays
          && String(winnerRow.reason).trim() === reason
          && String(winnerRow.balance_id) === String(before.balance_id)
        if (samePayload) {
          return { reused: true, balance: before, transactionId: winnerRow.id }
        }
        throw new HttpError(
          409,
          'Idempotency key sudah dipakai untuk penyesuaian saldo yang berbeda. Gunakan key baru.',
        )
      }
      await writeAudit(client, req, 'BALANCE_ADJUSTED', 'LEAVE_BALANCE', before.balance_id, {
        periodYear: year,
        availableDays: Number(before.available_days),
        adjustmentDays: Number(before.adjustment_days),
      }, {
        reason,
        employeeId,
        periodYear: year,
        deltaDays,
        availableDays: availableAfter,
        adjustmentDays: Number(before.adjustment_days) + deltaDays,
        reference,
      })
      const updated = await client.query(
        `SELECT id AS balance_id, period_year, allocated_days, adjustment_days,
                carry_over_days, used_days, reserved_days, available_days
         FROM cuti.leave_balances WHERE id = $1`,
        [before.balance_id],
      )
      return { reused: false, balance: updated.rows[0], transactionId: inserted.rows[0].id }
    })
    res.status(201).json({
      ok: true,
      reused: result.reused,
      message: result.reused
        ? 'Penyesuaian ini sudah pernah disimpan.'
        : `Penyesuaian ${deltaDays > 0 ? '+' : ''}${deltaDays} hari tersimpan.`,
      balance: {
        balanceId: result.balance.balance_id,
        periodYear: result.balance.period_year,
        allocatedDays: result.balance.allocated_days,
        adjustmentDays: result.balance.adjustment_days,
        carryOverDays: result.balance.carry_over_days,
        usedDays: result.balance.used_days,
        reservedDays: result.balance.reserved_days,
        availableDays: result.balance.available_days,
      },
      transactionId: result.transactionId,
    })
  }))
}
