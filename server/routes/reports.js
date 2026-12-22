import { HttpError } from '../cancellation.js'
import { generateReportPdf } from '../report-pdf.js'

// Diekspor karena audit CSV dan export.csv pengajuan di index.js juga memakainya.
export function safeSpreadsheetText(value) {
  const text = value === null || value === undefined ? '' : String(value)
  return /^[\t\r ]*[=+\-@]/.test(text) ? `'${text}` : text
}

// Route admin laporan cuti (JSON, PDF, XLS). Dipindah verbatim dari index.js.
export function registerReports(app, { pool, requireAuth, asyncRoute, positiveId, optionalId, requireAdmin, requireCalendarAdmin, transaction, writeAudit, parseDate, guardHeavyExport, guardUpload, upload, sortExpression, statusOrderSql }) {
  app.get('/api/admin/reports/leaves', requireAuth, asyncRoute(async (req, res) => {
    requireAdmin(req.user)
    const validDateRe = /^\d{4}-\d{2}-\d{2}$/
    const startDate = String(req.query.startDate || '')
    const endDate = String(req.query.endDate || '')
    if (startDate && !validDateRe.test(startDate)) throw new HttpError(400, 'Format startDate harus YYYY-MM-DD.')
    if (endDate && !validDateRe.test(endDate)) throw new HttpError(400, 'Format endDate harus YYYY-MM-DD.')
    const unitId = optionalId(req.query.unitId, 'Unit laporan')
    const routeId = optionalId(req.query.routeId, 'Rute laporan')
    const leaveTypeId = optionalId(req.query.leaveTypeId, 'Jenis cuti laporan')

    const unitsResult = await pool.query(
      `SELECT id, name FROM cuti.organizational_units WHERE deleted_at IS NULL ORDER BY name`,
    )
    const routesResult = await pool.query(
      `SELECT id, code, name FROM cuti.approval_routes WHERE is_active ORDER BY id`,
    )
    const leaveTypesResult = await pool.query(
      `SELECT id, code, name, deducts_annual_balance FROM cuti.leave_types WHERE is_active ORDER BY sort_order`,
    )
    const categoryCodes = ['PNS_TU', 'PNS', 'PPPK_PPNPN_TU', 'PPPK_PPNPN', 'KONTRAK']
    const categoryId = String(req.query.categoryId || '').trim()
    const categoryIdClean = categoryCodes.includes(categoryId) ? categoryId : null

    const params = { startDate: startDate || null, endDate: endDate || null, unitId, routeId, leaveTypeId, categoryId: categoryIdClean, sortBy: req.query.sortBy, sortDir: req.query.sortDir }
    const qbase = buildReportBaseQuery(params)

    // Summary metrics
    const summaryRows = await pool.query(qbase.summarySql, qbase.values)
    const summary = summaryRows.rows[0] || { total_submissions: 0, approved_count: 0, rejected_count: 0, cancelled_count: 0, total_requested_days: 0, total_approved_days: 0, avg_duration: 0 }

    // Per-unit pivot
    const pivotRows = await pool.query(qbase.pivotSql, qbase.values)
    const pivotMap = {}
    for (const row of pivotRows.rows) {
      const uname = row.unit_name
      if (!pivotMap[uname]) pivotMap[uname] = { unitName: uname, unitId: row.unit_id, typeCounts: {}, approvedCount: 0, totalCount: 0 }
      const bucket = pivotMap[uname]
      bucket.typeCounts[row.leave_type_code] = Number(row.cnt)
      bucket.totalCount += Number(row.cnt)
      if (row.status === 'APPROVED') bucket.approvedCount += Number(row.cnt)
    }
    const recapRows = Object.values(pivotMap).sort((a, b) => (a.unitId ?? 0) - (b.unitId ?? 0))

    // Composition
    const compRows = await pool.query(qbase.compSql, qbase.values)
    const totalSubs = Number(summary.total_submissions) || 1
    const composition = compRows.rows.map((r) => ({
      leaveTypeCode: r.leave_type_code,
      leaveTypeName: r.leave_type_name,
      deductsAnnual: !!r.deducts_annual_balance,
      count: Number(r.cnt),
      pct: totalSubs > 0 ? Math.round(Number(r.cnt) / totalSubs * 10000) / 100 : 0,
    }))

    // Cancellations detail
    const cancelRows = await pool.query(qbase.cancelSql, qbase.values)

    res.json({
      summary: {
        totalPengajuan: Number(summary.total_submissions) || 0,
        totalDisetujui: Number(summary.approved_count) || 0,
        totalDitolak: Number(summary.rejected_count) || 0,
        totalPembatalan: Number(summary.cancelled_count) || 0,
        totalHariDiberikan: Number(summary.total_approved_days) || 0,
        rataRataDurasi: Number(summary.avg_duration) || 0,
      },
      recapPerUnit: recapRows,
      composition,
      cancellations: cancelRows.rows.map((r) => ({
        requestNumber: r.request_number,
        employeeName: r.employee_name,
        employeeCategory: r.employee_category,
        employeeUnitName: r.employee_unit_name,
        leaveTypeName: r.leave_type_name,
        startDate: r.start_date,
        endDate: r.end_date,
        approvedDays: r.approved_working_days,
        usedDays: r.used_days,
        restoredDays: r.restored_days,
        cancellationReason: r.cancellation_reason,
        cancelledAt: r.cancelled_at,
        processedByName: r.processed_by_name,
      })),
      filters: { units: unitsResult.rows, categories: categoryCodes, routes: routesResult.rows, leaveTypes: leaveTypesResult.rows },
    })
  }))

  async function loadReportForExport(query) {
    const validDateRe = /^\d{4}-\d{2}-\d{2}$/
    const startDate = String(query.startDate || '')
    const endDate = String(query.endDate || '')
    if (startDate && !validDateRe.test(startDate)) throw new HttpError(400, 'Format startDate harus YYYY-MM-DD.')
    if (endDate && !validDateRe.test(endDate)) throw new HttpError(400, 'Format endDate harus YYYY-MM-DD.')
    const unitId = optionalId(query.unitId, 'Unit laporan')
    const routeId = optionalId(query.routeId, 'Rute laporan')
    const leaveTypeId = optionalId(query.leaveTypeId, 'Jenis cuti laporan')
    const categoryCodes = ['PNS_TU', 'PNS', 'PPPK_PPNPN_TU', 'PPPK_PPNPN', 'KONTRAK']
    const categoryId = String(query.categoryId || '').trim()
    const categoryIdClean = categoryCodes.includes(categoryId) ? categoryId : null

    const params = {
      startDate: startDate || null,
      endDate: endDate || null,
      unitId,
      routeId,
      leaveTypeId,
      categoryId: categoryIdClean,
      sortBy: query.sortBy,
      sortDir: query.sortDir,
    }
    const qbase = buildReportBaseQuery(params)
    const [summaryRows, pivotRows, compRows, cancelRows, leaveTypesResult, unitsResult, routesResult] = await Promise.all([
      pool.query(qbase.summarySql, qbase.values),
      pool.query(qbase.pivotSql, qbase.values),
      pool.query(qbase.compSql, qbase.values),
      pool.query(qbase.cancelSql, qbase.values),
      pool.query(`SELECT id, code, name, deducts_annual_balance FROM cuti.leave_types WHERE is_active ORDER BY sort_order`),
      pool.query(`SELECT id, name FROM cuti.organizational_units WHERE deleted_at IS NULL ORDER BY name`),
      pool.query(`SELECT id, code, name FROM cuti.approval_routes WHERE is_active ORDER BY id`),
    ])
    const summary = summaryRows.rows[0] || {}
    const pivotMap = {}
    for (const row of pivotRows.rows) {
      if (!pivotMap[row.unit_name]) {
        pivotMap[row.unit_name] = { unitName: row.unit_name, unitId: row.unit_id, typeCounts: {}, approvedCount: 0, totalCount: 0 }
      }
      const bucket = pivotMap[row.unit_name]
      bucket.typeCounts[row.leave_type_code] = Number(row.cnt)
      bucket.totalCount += Number(row.cnt)
      if (row.status === 'APPROVED') bucket.approvedCount += Number(row.cnt)
    }
    const recapPerUnit = Object.values(pivotMap).sort((a, b) => (a.unitId ?? 0) - (b.unitId ?? 0))
    const totalSubs = Number(summary.total_submissions) || 1
    const composition = compRows.rows.map((r) => ({
      leaveTypeCode: r.leave_type_code,
      leaveTypeName: r.leave_type_name,
      deductsAnnual: !!r.deducts_annual_balance,
      count: Number(r.cnt),
      pct: Math.round(Number(r.cnt) / totalSubs * 10000) / 100,
    }))
    const cancellations = cancelRows.rows.map((r) => ({
      requestNumber: r.request_number,
      employeeName: r.employee_name,
      employeeCategory: r.employee_category,
      employeeUnitName: r.employee_unit_name,
      leaveTypeName: r.leave_type_name,
      startDate: r.start_date,
      endDate: r.end_date,
      approvedDays: r.approved_working_days,
      usedDays: r.used_days,
      restoredDays: r.restored_days,
      cancellationReason: r.cancellation_reason,
      cancelledAt: r.cancelled_at,
      processedByName: r.processed_by_name,
    }))
    const label = (list, id, field = 'name') => list.find((item) => String(item.id) === String(id))?.[field] || '—'
    const filtersText = [
      `Periode: ${startDate || 'semua'} s.d. ${endDate || 'semua'}`,
      `Unit: ${unitId !== null ? label(unitsResult.rows, unitId) : 'Semua'}`,
      `Kategori: ${categoryIdClean || 'Semua'}`,
      `Rute: ${routeId !== null ? label(routesResult.rows, routeId) : 'Semua'}`,
      `Jenis cuti: ${leaveTypeId !== null ? label(leaveTypesResult.rows, leaveTypeId) : 'Semua'}`,
    ].join('  |  ')

    return {
      summary: {
        totalPengajuan: Number(summary.total_submissions) || 0,
        totalDisetujui: Number(summary.approved_count) || 0,
        totalDitolak: Number(summary.rejected_count) || 0,
        totalPembatalan: Number(summary.cancelled_count) || 0,
        totalHariDiberikan: Number(summary.total_approved_days) || 0,
        rataRataDurasi: Number(summary.avg_duration) || 0,
      },
      recapPerUnit,
      composition,
      cancellations,
      leaveTypes: leaveTypesResult.rows,
      filtersText,
    }
  }

  app.get('/api/admin/reports/leaves.pdf', requireAuth, guardHeavyExport, asyncRoute(async (req, res) => {
    requireAdmin(req.user)
    const report = await loadReportForExport(req.query)
    const pdf = await generateReportPdf(report)
    const today = new Date().toISOString().slice(0, 10)
    res.setHeader('Content-Type', 'application/pdf')
    res.setHeader('Content-Disposition', `attachment; filename="Laporan-Cuti-${today}.pdf"`)
    res.send(pdf)
  }))

  app.get('/api/admin/reports/leaves.xls', requireAuth, guardHeavyExport, asyncRoute(async (req, res) => {
    requireAdmin(req.user)
    const report = await loadReportForExport(req.query)
    const summary = {
      total_submissions: report.summary.totalPengajuan,
      approved_count: report.summary.totalDisetujui,
      rejected_count: report.summary.totalDitolak,
      cancelled_count: report.summary.totalPembatalan,
      total_approved_days: report.summary.totalHariDiberikan,
      avg_duration: report.summary.rataRataDurasi,
    }
    const compRows = report.composition.map((row) => ({
      leave_type_name: row.leaveTypeName,
      deducts_annual_balance: row.deductsAnnual,
      cnt: row.count,
      pct: row.pct,
    }))
    const cancelRows = report.cancellations.map((row) => ({
      request_number: row.requestNumber,
      employee_name: row.employeeName,
      employee_category: row.employeeCategory,
      employee_unit_name: row.employeeUnitName,
      leave_type_name: row.leaveTypeName,
      start_date: row.startDate,
      end_date: row.endDate,
      approved_working_days: row.approvedDays,
      used_days: row.usedDays,
      restored_days: row.restoredDays,
      cancellation_reason: row.cancellationReason,
      cancelled_at: row.cancelledAt,
      processed_by_name: row.processedByName,
    }))
    const sheets = [
      buildSummarySheet(summary),
      buildRecapSheet(report.recapPerUnit),
      buildCompositionSheet(compRows),
      buildCancellationSheet(cancelRows),
    ]
    const xml = buildXlsWorkbook(sheets)
    const today = new Date().toISOString().slice(0, 10)
    res.setHeader('Content-Type', 'application/vnd.ms-excel')
    res.setHeader('Content-Disposition', `attachment; filename="Laporan-Cuti-${today}.xls"`)
    res.send(xml)
  }))

  function buildCompositionSheet(rows) {
    const h = ['Jenis Cuti', 'Potong Saldo Tahunan', 'Jumlah', 'Persentase']
    const mapped = rows.map((r) => [r.leave_type_name, r.deducts_annual_balance ? 'Ya' : 'Tidak', Number(r.cnt) || 0, `${Number(r.pct) || 0}%`])
    return worksheet('Komposisi', h, mapped, { 0: 260, 1: 160, 2: 100, 3: 100 }, ['String', 'String', 'Number', 'String'])
  }

  const REPORT_SORT_FIELDS = {
    requestNumber: 'lr.request_number',
    employee: 'COALESCE(lr.employee_name, e.full_name)',
    leaveType: 'lt.name',
    startDate: 'lr.start_date',
    workingDays: 'lr.approved_working_days',
    submittedAt: 'COALESCE(lr.submitted_at, lr.created_at)',
    status: statusOrderSql('lr.status'),
  }

  function buildReportBaseQuery(params) {
    const values = []
    const conditions = ['e.deleted_at IS NULL']
    const add = (value) => { values.push(value); return `$${values.length}` }
    if (params.startDate) conditions.push(`lr.start_date >= ${add(params.startDate)}`)
    if (params.endDate) conditions.push(`lr.end_date <= ${add(params.endDate)}`)
    if (params.unitId !== null) conditions.push(`lr.employee_unit_id = ${add(params.unitId)}`)
    if (params.categoryId) conditions.push(`e.employment_category = ${add(params.categoryId)}`)
    if (params.routeId !== null) conditions.push(`lr.route_id = ${add(params.routeId)}`)
    if (params.leaveTypeId !== null) conditions.push(`lr.leave_type_id = ${add(params.leaveTypeId)}`)
    const where = conditions.join(' AND ')
    const baseJoin = `FROM cuti.leave_requests lr JOIN cuti.employees e ON e.id = lr.employee_id`
    const pivotJoin = `${baseJoin} LEFT JOIN cuti.organizational_units ou ON ou.id = lr.employee_unit_id LEFT JOIN cuti.leave_types lt ON lt.id = lr.leave_type_id`
    const cancelJoin = `${baseJoin} LEFT JOIN cuti.leave_cancellations lc ON lc.leave_request_id = lr.id AND lr.status IN ('WITHDRAWN','CANCELLED') LEFT JOIN cuti.users u ON u.id = lc.processed_by_user_id`
    const whereClause = `WHERE ${where}`
    const summarySql = `
      SELECT
        COUNT(*) AS total_submissions,
        SUM(CASE WHEN lr.status = 'APPROVED' THEN 1 ELSE 0 END) AS approved_count,
        SUM(CASE WHEN lr.status = 'REJECTED' THEN 1 ELSE 0 END) AS rejected_count,
        SUM(CASE WHEN lr.status IN ('WITHDRAWN','CANCELLED') THEN 1 ELSE 0 END) AS cancelled_count,
        COALESCE(SUM(lr.requested_working_days), 0) AS total_requested_days,
        COALESCE(SUM(lr.approved_working_days), 0) AS total_approved_days,
        ROUND(COALESCE(AVG(lr.requested_working_days)::numeric, 0), 2) AS avg_duration
      ${baseJoin} ${whereClause}`
    const pivotSql = `
      SELECT ou.name AS unit_name, ou.id AS unit_id, lt.code AS leave_type_code, lr.status, COUNT(*) AS cnt
      ${pivotJoin} ${whereClause}
      GROUP BY ou.name, ou.id, lt.code, lt.sort_order, lr.status
      ORDER BY ou.name, lt.sort_order`
    const compSql = `
      SELECT lt.code AS leave_type_code, lt.name AS leave_type_name, lt.deducts_annual_balance, COUNT(*) AS cnt
      ${baseJoin} JOIN cuti.leave_types lt ON lt.id = lr.leave_type_id
      ${whereClause}
      GROUP BY lt.code, lt.name, lt.deducts_annual_balance, lt.sort_order
      ORDER BY lt.sort_order`
    const cancelSql = `
      SELECT lr.request_number, lr.employee_name, lr.employee_category, lr.employee_unit_name,
             lt.name AS leave_type_name, lr.start_date::text AS start_date, lr.end_date::text AS end_date,
             lr.approved_working_days, lc.used_days, lc.restored_days,
             lc.reason AS cancellation_reason, lc.cancelled_at::text AS cancelled_at,
             u.full_name AS processed_by_name
      ${cancelJoin} JOIN cuti.leave_types lt ON lt.id = lr.leave_type_id
      WHERE ${where} AND lr.status IN ('WITHDRAWN','CANCELLED')
      ORDER BY ${sortExpression(params, REPORT_SORT_FIELDS, 'submittedAt', 'lr.id DESC')}`
    return { summarySql, pivotSql, compSql, cancelSql, values }
  }

  function escapeXml(str) {
    if (str === null || str === undefined) return ''
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;')
  }

  function cellValue(v, type = 'String') {
    if (v === null || v === undefined) return '<Cell><Data ss:Type="String"></Data></Cell>'
    if (type === 'Number') {
      const num = Number(v)
      if (Number.isFinite(num)) return `<Cell><Data ss:Type="Number">${num}</Data></Cell>`
      return `<Cell><Data ss:Type="String">${escapeXml(safeSpreadsheetText(v))}</Data></Cell>`
    }
    return `<Cell><Data ss:Type="String">${escapeXml(safeSpreadsheetText(v))}</Data></Cell>`
  }

  function dataRow(values, types = []) {
    return '<Row>' + values.map((v, i) => cellValue(v, types[i] || 'String')).join('') + '</Row>'
  }

  function worksheet(name, headers, rows, widthOverrides = {}, types = []) {
    const colWidths = Object.entries(widthOverrides).map(([, w]) => `<Column ss:Width="${w}"/>`).join('')
    return `
      <Worksheet ss:Name="${escapeXml(name)}">
        <Table x:FullColumns="1" x:FullRows="1">
          ${colWidths}
          <Row>${headers.map((h) => `<Cell ss:StyleID="header"><Data ss:Type="String">${escapeXml(h)}</Data></Cell>`).join('')}</Row>
          ${rows.map((r) => dataRow(r, types)).join('\n')}
        </Table>
        <x:ExcelDocumentContents>
          <x:SheetPosition X="${name === 'Ringkasan' ? 0 : name === 'Rekap Satuan Kerja' ? 1 : 2}"/>
        </x:ExcelDocumentContents>
      </Worksheet>`
  }

  function buildXlsWorkbook(sheetXmlParts) {
    return `<?xml version="1.0"?>
  <?mso-application progid="Excel.Sheet"?>
  <Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"
    xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"
    xmlns:x="urn:schemas-microsoft-com:office:excel">
    <Styles>
      <Style ss:ID="header">
        <Font ss:Bold="1" ss:Color="#FFFFFF"/>
        <Interior ss:Color="#4472C4" ss:Pattern="Solid"/>
        <Alignment ss:Horizontal="Center" ss:Vertical="Center"/>
        <Borders>
          <Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1"/>
        </Borders>
      </Style>
    </Styles>
    ${sheetXmlParts.join('\n\n  ')}
  </Workbook>`
  }

  function buildSummarySheet(summary) {
    const h = ['Total Pengajuan', 'Disetujui', 'Ditolak', 'Pembatalan', 'Total Hari Diberikan', 'Rata-rata Durasi (hari)']
    const r = [[
      summary.total_submissions ?? 0,
      summary.approved_count ?? 0,
      summary.rejected_count ?? 0,
      summary.cancelled_count ?? 0,
      summary.total_approved_days ?? 0,
      summary.avg_duration ?? 0,
    ]]
    return worksheet('Ringkasan', h, r, { 0: 160, 1: 100, 2: 80, 3: 90, 4: 150, 5: 180 }, ['Number', 'Number', 'Number', 'Number', 'Number', 'Number'])
  }

  function buildRecapSheet(rows) {
    const h = ['Nama Satuan Kerja', 'Cuti Tahunan', 'Cuti Besar', 'Cuti Sakit', 'Cuti Melahirkan', 'Cuti Alasan Penting', 'Cuti di Luar TN', 'Total']
    const codes = ['ANNUAL', 'LONG', 'SICK', 'MATERNITY', 'IMPORTANT_REASON', 'UNPAID']
    const mapped = rows.map((r) => {
      const tc = r.typeCounts || {}
      const total = codes.reduce((s, c) => s + (tc[c] || 0), 0)
      return [r.unitName, tc.ANNUAL ?? 0, tc.LONG ?? 0, tc.SICK ?? 0, tc.MATERNITY ?? 0, tc.IMPORTANT_REASON ?? 0, tc.UNPAID ?? 0, total]
    })
    return worksheet('Rekap Satuan Kerja', h, mapped, { 0: 220, 1: 120, 2: 100, 3: 100, 4: 120, 5: 150, 6: 160, 7: 80 }, ['String', 'Number', 'Number', 'Number', 'Number', 'Number', 'Number', 'Number'])
  }

  function buildCancellationSheet(rows) {
    const h = ['Nomor Pengajuan', 'Pegawai', 'Kategori', 'Satuan Kerja', 'Jenis Cuti', 'Tanggal Mulai', 'Tanggal Selesai', 'Disetujui', 'Digunakan', 'Dikembalikan', 'Alasan', 'Waktu Pembatalan', 'Petugas']
    const mapped = rows.map((r) => [
      r.request_number, r.employee_name, r.employee_category, r.employee_unit_name,
      r.leave_type_name, r.start_date, r.end_date, r.approved_working_days ?? 0,
      r.used_days ?? 0, r.restored_days ?? 0, r.cancellation_reason ?? '', r.cancelled_at ?? '',
      r.processed_by_name ?? '',
    ])
    return worksheet('Pembatalan', h, mapped, { 0: 140, 1: 140, 2: 90, 3: 160, 4: 110, 5: 110, 6: 110, 7: 70, 8: 70, 9: 80, 10: 260, 11: 140, 12: 140 }, ['String', 'String', 'String', 'String', 'String', 'String', 'String', 'Number', 'Number', 'Number', 'String', 'String', 'String'])
  }

  // ============================================================
  // CALENDAR VERSION MANAGEMENT
  // ============================================================
}
