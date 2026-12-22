import { HttpError } from '../cancellation.js'

// Route direktori pegawai dan detail saldo per pegawai. Dipindah verbatim dari index.js.
export function registerDirectory(app, { pool, requireAuth, asyncRoute, positiveId, optionalId, requireAdmin, transaction, writeAudit, directoryScope, balancePeriodYear, mapBalanceRow, buildBalanceFilters, loadBalanceLedger, hasRole }) {
  app.get('/api/directory', requireAuth, asyncRoute(async (req, res) => {
    const scope = directoryScope(req.user)
    const year = req.query.year === undefined || req.query.year === ''
      ? new Date().getFullYear()
      : balancePeriodYear(req.query.year)
    const values = [...scope.values]
    const conditions = [scope.sql]
    const add = (value) => {
      values.push(value)
      return `$${values.length}`
    }
    if (req.query.q) {
      const search = `%${String(req.query.q).trim()}%`
      const fullName = add(search)
      const identity = add(search)
      conditions.push(`(d.full_name ILIKE ${fullName} OR COALESCE(d.nip, d.nik, '') ILIKE ${identity})`)
    }
    if (req.query.category) conditions.push(`d.employment_category = ${add(String(req.query.category))}`)
    if (req.query.unitId) conditions.push(`d.organizational_unit_id = ${add(String(req.query.unitId))}`)
    const employmentStatus = String(req.query.employmentStatus || '')
    if (['ACTIVE', 'INACTIVE'].includes(employmentStatus)) {
      conditions.push(`d.employment_status = ${add(employmentStatus)}`)
    }
    const teamId = optionalId(req.query.teamId, 'Tim kerja')
    if (teamId !== null) {
      conditions.push(`EXISTS (
        SELECT 1 FROM cuti.work_team_members wtm
        WHERE wtm.employee_id = d.employee_id AND wtm.work_team_id = ${add(teamId)}
          AND wtm.deleted_at IS NULL AND wtm.effective_from <= current_date
          AND (wtm.effective_to IS NULL OR wtm.effective_to >= current_date)
      )`)
    }
    if (req.query.leaveStatus === 'ON_LEAVE') {
      conditions.push(`EXISTS (
        SELECT 1 FROM cuti.leave_requests r
        WHERE r.employee_id = d.employee_id AND r.status = 'APPROVED'
          AND current_date BETWEEN r.start_date AND r.end_date
      )`)
    } else if (req.query.leaveStatus === 'UPCOMING') {
      conditions.push(`NOT EXISTS (
        SELECT 1 FROM cuti.leave_requests r
        WHERE r.employee_id = d.employee_id AND r.status = 'APPROVED'
          AND current_date BETWEEN r.start_date AND r.end_date
      ) AND EXISTS (
        SELECT 1 FROM cuti.leave_requests r
        WHERE r.employee_id = d.employee_id AND r.status = 'APPROVED'
          AND r.start_date > current_date
      )`)
    } else if (req.query.leaveStatus === 'NONE') {
      conditions.push(`NOT EXISTS (
        SELECT 1 FROM cuti.leave_requests r
        WHERE r.employee_id = d.employee_id AND r.status = 'APPROVED'
          AND r.end_date >= current_date
      )`)
    }
    const yearParam = add(year)
    const base = `
      WITH directory AS (
        SELECT d.*,
          annual_balance.id AS balance_id,
          annual_balance.period_year AS balance_period_year,
          annual_balance.allocated_days AS balance_allocated_days,
          annual_balance.adjustment_days AS balance_adjustment_days,
          annual_balance.carry_over_days AS balance_carry_over_days,
          annual_balance.used_days AS balance_used_days,
          annual_balance.reserved_days AS balance_reserved_days,
          annual_balance.available_days AS balance_available_days,
          current_leave.request_number AS current_leave_request_number,
          current_leave.start_date AS current_leave_start_date,
          current_leave.end_date AS current_leave_end_date,
          CASE
            WHEN EXISTS (
              SELECT 1 FROM cuti.leave_requests r
              WHERE r.employee_id = d.employee_id AND r.status = 'APPROVED'
                AND current_date BETWEEN r.start_date AND r.end_date
            ) THEN 'ON_LEAVE'
            WHEN EXISTS (
              SELECT 1 FROM cuti.leave_requests r
              WHERE r.employee_id = d.employee_id AND r.status = 'APPROVED'
                AND r.start_date > current_date
            ) THEN 'UPCOMING'
            ELSE 'NONE'
          END AS leave_status
        FROM cuti.v_employee_directory d
        LEFT JOIN LATERAL (
          SELECT lb.id, lb.period_year, lb.allocated_days, lb.adjustment_days,
                 lb.carry_over_days, lb.used_days, lb.reserved_days, lb.available_days
          FROM cuti.leave_balances lb
          JOIN cuti.leave_types lt ON lt.id = lb.leave_type_id
          WHERE lb.employee_id = d.employee_id
            AND lt.code = 'ANNUAL'
            AND lb.period_year = ${yearParam}
          ORDER BY lb.id DESC
          LIMIT 1
        ) annual_balance ON TRUE
        LEFT JOIN LATERAL (
          SELECT r.request_number, r.start_date::text AS start_date, r.end_date::text AS end_date
          FROM cuti.leave_requests r
          WHERE r.employee_id = d.employee_id AND r.status = 'APPROVED'
            AND r.end_date >= current_date
          ORDER BY (r.start_date <= current_date) DESC, r.start_date
          LIMIT 1
        ) current_leave ON TRUE
        WHERE ${conditions.join(' AND ')}
      )`
    const unitsResult = await pool.query(
      `SELECT DISTINCT d.organizational_unit_id AS id, d.unit_name
       FROM cuti.v_employee_directory d
       WHERE ${scope.sql}
       ORDER BY d.unit_name`,
      scope.values,
    )
    const categoriesResult = await pool.query(
      `SELECT DISTINCT d.employment_category AS code
       FROM cuti.v_employee_directory d
       WHERE ${scope.sql}
       ORDER BY d.employment_category`,
      scope.values,
    )
    const teamsResult = await pool.query(
      `SELECT DISTINCT wt.id, wt.name
       FROM cuti.work_teams wt
       JOIN cuti.work_team_members wtm ON wtm.work_team_id = wt.id AND wtm.deleted_at IS NULL
       JOIN cuti.v_employee_directory d ON d.employee_id = wtm.employee_id
       WHERE wt.is_active AND wt.deleted_at IS NULL
         AND wtm.effective_from <= current_date
         AND (wtm.effective_to IS NULL OR wtm.effective_to >= current_date)
         AND ${scope.sql}
       ORDER BY wt.name`,
      scope.values,
    )
    const countResult = await pool.query(
      `${base}
       SELECT count(*)::integer AS total,
              count(*) FILTER (WHERE leave_status = 'ON_LEAVE')::integer AS on_leave,
              count(*) FILTER (WHERE leave_status = 'UPCOMING')::integer AS upcoming,
              count(DISTINCT organizational_unit_id)::integer AS units,
              COALESCE(sum(balance_available_days), 0)::integer AS available_days
       FROM directory`,
      values,
    )
    const limit = Math.min(Math.max(Number(req.query.limit) || 25, 1), 50)
    const offset = Math.max(Number(req.query.offset) || 0, 0)
    const limitParam = add(limit)
    const offsetParam = add(offset)
    const rowsResult = await pool.query(
      `${base}
       SELECT employee_id, full_name, nip, nik, employment_category, profession,
              employment_status, organizational_unit_id, unit_name, position_name,
              team_names,
              balance_id, balance_period_year, balance_allocated_days,
              balance_adjustment_days, balance_carry_over_days, balance_used_days,
              balance_reserved_days, balance_available_days,
              leave_status, current_leave_request_number,
              current_leave_start_date, current_leave_end_date,
              (SELECT count(*)::integer FROM cuti.leave_request_days rd
                 JOIN cuti.leave_requests r2 ON r2.id = rd.leave_request_id
                 JOIN cuti.leave_types lt2 ON lt2.id = r2.leave_type_id
                WHERE r2.employee_id = d.employee_id AND r2.status = 'APPROVED'
                  AND rd.is_counted AND lt2.code = 'SICK') AS sick_days_used,
              (SELECT count(*)::integer FROM cuti.leave_request_days rd
                 JOIN cuti.leave_requests r2 ON r2.id = rd.leave_request_id
                 JOIN cuti.leave_types lt2 ON lt2.id = r2.leave_type_id
                WHERE r2.employee_id = d.employee_id AND r2.status = 'APPROVED'
                  AND rd.is_counted AND lt2.code = 'IMPORTANT_REASON') AS important_reason_days_used
       FROM directory d
       ORDER BY full_name
       LIMIT ${limitParam} OFFSET ${offsetParam}`,
      values,
    )
    const yearsResult = await pool.query(
      `SELECT DISTINCT period_year FROM cuti.leave_balances ORDER BY period_year DESC`,
    )
    const items = rowsResult.rows.map((row) => ({
      employeeId: row.employee_id,
      fullName: row.full_name,
      identity: row.nip || row.nik || '',
      category: row.employment_category,
      profession: row.profession,
      employmentStatus: row.employment_status,
      unitId: row.organizational_unit_id,
      unitName: row.unit_name,
      teamNames: row.team_names || '',
      positionName: row.position_name,
      balanceId: row.balance_id,
      allocatedDays: row.balance_allocated_days,
      adjustmentDays: row.balance_adjustment_days,
      carryOverDays: row.balance_carry_over_days,
      usedDays: row.balance_used_days,
      reservedDays: row.balance_reserved_days,
      availableDays: row.balance_available_days,
      periodYear: row.balance_period_year,
      sickDaysUsed: row.sick_days_used,
      importantReasonDaysUsed: row.important_reason_days_used,
      leaveStatus: row.leave_status,
      currentLeave: row.current_leave_request_number
        ? {
            requestNumber: row.current_leave_request_number,
            startDate: row.current_leave_start_date,
            endDate: row.current_leave_end_date,
          }
        : null,
    }))
    const yearSet = new Set(yearsResult.rows.map((row) => Number(row.period_year)))
    yearSet.add(new Date().getFullYear())
    yearSet.add(new Date().getFullYear() + 1)
    yearSet.add(year)
    res.json({
      items,
      summary: countResult.rows[0],
      units: unitsResult.rows,
      categories: categoriesResult.rows,
      teams: teamsResult.rows,
      years: [...yearSet].sort((a, b) => b - a),
      periodYear: year,
    })
  }))

  app.get('/api/directory/:employeeId', requireAuth, asyncRoute(async (req, res) => {
    const employeeId = positiveId(req.params.employeeId, 'Pegawai')
    const year = req.query.year === undefined || req.query.year === ''
      ? new Date().getFullYear()
      : balancePeriodYear(req.query.year)
    const scope = directoryScope(req.user)
    const values = [...scope.values]
    const add = (value) => {
      values.push(value)
      return `$${values.length}`
    }
    const employeeParam = add(employeeId)
    const employeeResult = await pool.query(
      `SELECT d.employee_id, d.full_name, d.nip, d.nik, d.employment_category,
              d.profession, d.employment_status, d.organizational_unit_id,
              d.unit_name, d.position_name, d.team_names,
              current_leave.request_number AS current_leave_request_number,
              current_leave.start_date AS current_leave_start_date,
              current_leave.end_date AS current_leave_end_date,
              CASE
                WHEN EXISTS (
                  SELECT 1 FROM cuti.leave_requests r
                  WHERE r.employee_id = d.employee_id AND r.status = 'APPROVED'
                    AND current_date BETWEEN r.start_date AND r.end_date
                ) THEN 'ON_LEAVE'
                WHEN EXISTS (
                  SELECT 1 FROM cuti.leave_requests r
                  WHERE r.employee_id = d.employee_id AND r.status = 'APPROVED'
                    AND r.start_date > current_date
                ) THEN 'UPCOMING'
                ELSE 'NONE'
              END AS leave_status
       FROM cuti.v_employee_directory d
       LEFT JOIN LATERAL (
         SELECT r.request_number, r.start_date::text AS start_date, r.end_date::text AS end_date
         FROM cuti.leave_requests r
         WHERE r.employee_id = d.employee_id AND r.status = 'APPROVED'
           AND r.end_date >= current_date
         ORDER BY (r.start_date <= current_date) DESC, r.start_date
         LIMIT 1
       ) current_leave ON TRUE
       WHERE d.employee_id = ${employeeParam} AND ${scope.sql}`,
      values,
    )
    if (!employeeResult.rowCount) {
      throw new HttpError(404, 'Pegawai tidak ditemukan atau di luar cakupan akses Anda.')
    }
    const balanceResult = await pool.query(
      `SELECT b.id AS balance_id, b.period_year, b.allocated_days, b.adjustment_days,
              b.carry_over_days, b.used_days, b.reserved_days, b.available_days
       FROM cuti.leave_balances b
       JOIN cuti.leave_types lt ON lt.id = b.leave_type_id
       WHERE b.employee_id = $1 AND lt.code = 'ANNUAL' AND b.period_year = $2`,
      [employeeId, year],
    )
    const balanceRow = balanceResult.rows[0]
    const canAdjust = hasRole(req.user, 'ADMIN')
    const ledger = balanceRow && canAdjust ? await loadBalanceLedger(balanceRow.balance_id) : []
    const employee = employeeResult.rows[0]
    res.json({
      employee: {
        employeeId: employee.employee_id,
        fullName: employee.full_name,
        identity: employee.nip || employee.nik || '',
        category: employee.employment_category,
        profession: employee.profession,
        employmentStatus: employee.employment_status,
        unitId: employee.organizational_unit_id,
        unitName: employee.unit_name,
        positionName: employee.position_name,
        teamNames: employee.team_names || '',
        leaveStatus: employee.leave_status,
        currentLeave: employee.current_leave_request_number
          ? {
              requestNumber: employee.current_leave_request_number,
              startDate: employee.current_leave_start_date,
              endDate: employee.current_leave_end_date,
            }
          : null,
      },
      balance: balanceRow
        ? {
            balanceId: balanceRow.balance_id,
            periodYear: balanceRow.period_year,
            allocatedDays: balanceRow.allocated_days,
            adjustmentDays: balanceRow.adjustment_days,
            carryOverDays: balanceRow.carry_over_days,
            usedDays: balanceRow.used_days,
            reservedDays: balanceRow.reserved_days,
            availableDays: balanceRow.available_days,
          }
        : null,
      ledger,
      periodYear: year,
      canAdjust,
    })
  }))

}
