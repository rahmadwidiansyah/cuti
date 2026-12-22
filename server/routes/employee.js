// Route sisi pegawai: jenis cuti, detail saldo, pratinjau hari kerja, dashboard. Dipindah verbatim dari index.js.
export function registerEmployee(app, { pool, requireAuth, asyncRoute, requireEmployee, getRequestContext, balancePeriodYear, hasStaffRole, queueScope }) {
  app.get('/api/leave-types', requireAuth, asyncRoute(async (req, res) => {
    requireEmployee(req.user)
    const result = await pool.query(
      `SELECT lt.code, lt.name, lt.description, lt.deducts_annual_balance,
              lp.requires_attachment, lp.attachment_min_count, lp.min_days, lp.max_days
       FROM cuti.leave_types lt
       JOIN cuti.leave_policies lp ON lp.leave_type_id = lt.id
       WHERE lt.is_active AND lp.is_allowed
         AND lp.employee_category = $1
         AND lp.effective_from <= current_date
         AND (lp.effective_to IS NULL OR lp.effective_to >= current_date)
       ORDER BY lt.sort_order`,
      [req.user.employee.employment_category],
    )
    res.json({ items: result.rows })
  }))

  app.get('/api/balance-details', requireAuth, asyncRoute(async (req, res) => {
    requireEmployee(req.user)
    const employeeId = req.user.employee.id
    const year = req.query.year === undefined || req.query.year === ''
      ? new Date().getFullYear()
      : balancePeriodYear(req.query.year)
    const summaryResult = await pool.query(
      `SELECT allocated_days, adjustment_days, carry_over_days, used_days,
              reserved_days, available_days, period_year
       FROM cuti.v_leave_balance_summary
       WHERE employee_id = $1 AND deducts_annual_balance AND period_year = $2
       LIMIT 1`,
      [employeeId, year],
    )
    const summary = summaryResult.rows[0] || null
    const typeResult = await pool.query(
      `SELECT lt.code, lt.name, lt.deducts_annual_balance,
              count(r.id)::integer AS total_requests,
              COALESCE(sum(CASE WHEN r.status = 'APPROVED' AND rd.is_counted THEN 1 ELSE 0 END), 0)::integer AS used_days
       FROM cuti.leave_types lt
       LEFT JOIN cuti.leave_requests r
         ON r.leave_type_id = lt.id AND r.employee_id = $1 AND r.status = 'APPROVED'
        AND extract(year FROM r.start_date) = $2
       LEFT JOIN cuti.leave_request_days rd ON rd.leave_request_id = r.id
       WHERE lt.is_active
       GROUP BY lt.id, lt.code, lt.name, lt.deducts_annual_balance
       ORDER BY lt.sort_order`,
      [employeeId, year],
    )
    const ledgerResult = await pool.query(
      `SELECT t.id, t.transaction_type, t.available_delta, t.used_delta, t.reason, t.occurred_at,
              r.request_number
       FROM cuti.leave_balance_transactions t
       JOIN cuti.leave_balances b ON b.id = t.balance_id
       LEFT JOIN cuti.leave_requests r ON r.id = t.leave_request_id
       WHERE b.employee_id = $1 AND b.period_year = $2
       ORDER BY t.occurred_at DESC, t.id DESC
       LIMIT 50`,
      [employeeId, year],
    )
    const running = []
    let balance = 0
    for (const row of [...ledgerResult.rows].reverse()) {
      balance += Number(row.available_delta || 0)
      const isConsumption = String(row.transaction_type).toUpperCase().includes('CONSUM')
      running.push({
        id: row.id,
        date: row.occurred_at,
        requestNumber: row.request_number || '-',
        transactionType: row.transaction_type,
        days: isConsumption ? -Number(row.used_delta || 0) : Number(row.available_delta || 0),
        reason: row.reason || '-',
        balanceAfter: balance,
      })
    }
    res.json({
      summary,
      types: typeResult.rows.map((row) => ({
        code: row.code,
        name: row.name,
        deductsAnnual: row.deducts_annual_balance,
        totalRequests: Number(row.total_requests),
        usedDays: Number(row.used_days),
      })),
      ledger: running.reverse(),
    })
  }))

  app.post('/api/preview', requireAuth, asyncRoute(async (req, res) => {
    const startDate = String(req.body?.startDate || '')
    const workingDays = Number(req.body?.workingDays)
    const result = await getRequestContext(pool, req.user, req.body?.leaveTypeCode, startDate, workingDays)
    res.json({
      startDate: result.startDate,
      endDate: result.endDate,
      workingDays: result.workingDays,
      days: result.days,
      annualBalance: result.balance
        ? {
            available: Number(result.balance.available_days),
            reservedAfter: Number(result.balance.reserved_days) + workingDays,
            remainingAfter: Number(result.balance.available_days) - workingDays,
          }
        : null,
      requiresAttachment: result.type.requires_attachment,
      attachmentMinCount: result.type.attachment_min_count,
    })
  }))

  app.get('/api/dashboard', requireAuth, asyncRoute(async (req, res) => {
    if (req.user.employee && !hasStaffRole(req.user)) {
      const employeeId = req.user.employee.id
      const [balanceResult, requestResult, nonAnnualResult, returnedResult] = await Promise.all([
        pool.query(
          `SELECT allocated_days, adjustment_days, carry_over_days, used_days,
                  reserved_days, available_days, period_year
           FROM cuti.v_leave_balance_summary
           WHERE employee_id = $1
             AND deducts_annual_balance
             AND period_year = extract(year FROM current_date)::smallint
           LIMIT 1`,
          [employeeId],
        ),
        pool.query(
          `SELECT r.id, r.request_number, lt.name AS leave_type_name,
                  r.start_date, r.end_date, r.requested_working_days, r.status,
                  r.submitted_at
           FROM cuti.leave_requests r
           JOIN cuti.leave_types lt ON lt.id = r.leave_type_id
           WHERE r.employee_id = $1
           ORDER BY r.created_at DESC
           LIMIT 5`,
          [employeeId],
        ),
        pool.query(
          `SELECT lt.code, lt.name,
                  COALESCE(sum(CASE WHEN rd.is_counted THEN 1 ELSE 0 END), 0)::integer AS days
           FROM cuti.leave_types lt
           LEFT JOIN cuti.leave_requests r
             ON r.leave_type_id = lt.id AND r.employee_id = $1
            AND r.status = 'APPROVED'
            AND r.start_date >= date_trunc('year', current_date)::date
           LEFT JOIN cuti.leave_request_days rd
             ON rd.leave_request_id = r.id AND rd.is_counted
           WHERE NOT lt.deducts_annual_balance
           GROUP BY lt.id
           ORDER BY lt.sort_order`,
          [employeeId],
        ),
        pool.query(
          `SELECT count(*)::integer AS total
           FROM cuti.leave_requests
           WHERE employee_id = $1 AND status = 'RETURNED_FOR_REVISION'`,
          [employeeId],
        ),
      ])
      res.json({
        kind: 'employee',
        balance: balanceResult.rows[0] || null,
        requests: requestResult.rows,
        nonAnnual: nonAnnualResult.rows,
        returnedCount: returnedResult.rows[0].total,
      })
      return
    }

    const scope = queueScope(req.user)
    const result = await pool.query(
      `SELECT count(*)::integer AS waiting,
              count(*) FILTER (WHERE is_overdue)::integer AS overdue
       FROM cuti.v_pending_approval_queue q
       WHERE ${scope.sql}`,
      scope.values,
    )
    res.json({
      kind: 'staff',
      waiting: result.rows[0].waiting,
      overdue: result.rows[0].overdue,
      roles: scope.roles,
    })
  }))
}
