const express = require('express');
const router = express.Router();
const db = require('../config/db');
const { writeAuditLog } = require('../services/auditService');
const { authenticate, authorize } = require('../middleware/auth');
const { csvLine, normalizeDate, normalizePhone, todayIso } = require('../utils/formatters');
const { getFinancialYear, getFinancialYearBounds, getFinancialYearOptions } = require('../services/financialYearService');

function normalizeCounter(value) {
  const text = String(value || '').trim();
  return /^(.*\/)?Counter\s*\d+$/i.test(text) ? text : '';
}

function normalizeCounterNoFromLabel(value) {
  const text = String(value || '').trim();
  const match = text.match(/(?:^|\/)Counter\s*(\d+)$/i);
  return match ? Number.parseInt(match[1], 10) : 0;
}

function counterRegexForNo(counterNo) {
  const number = Number.parseInt(counterNo, 10) || 0;
  return number > 0 ? `(^|/)Counter[[:space:]]*${number}$` : '';
}

function counterRegexForLabel(label) {
  return counterRegexForNo(normalizeCounterNoFromLabel(label));
}

function nextIsoDate(dateText) {
  const match = String(dateText || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return dateText;
  const date = new Date(Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]) + 1
  ));
  return date.toISOString().slice(0, 10);
}

function dateRangeBounds(from, to = from) {
  const start = from <= to ? from : to;
  const end = from <= to ? to : from;
  return { start, end, nextEnd: nextIsoDate(end) };
}

router.use(authenticate);

const approvals = require('../services/reportApprovalService').createApprovalStore();
router.post('/approvals', authorize('COUNTER'), (req, res) => {
  try { res.json(approvals.request(req.user, req.body.kind, req.body.params || {}, req.socket.remoteAddress)); }
  catch (err) { res.status(400).json({ error: err.message }); }
});
router.get('/approvals', authorize('SERVER'), (_req, res) => res.json(approvals.pending()));
router.get('/approvals/:id', authorize('COUNTER'), (req, res) => {
  const row = approvals.get(req.params.id, req.user);
  if (!row) return res.status(404).json({ error: 'Report request expired. Please request again.' });
  res.json(row);
});
router.delete('/approvals/:id', authorize('COUNTER'), (req, res) => {
  approvals.cancel(req.params.id, req.user);
  res.sendStatus(204);
});
router.post('/approvals/:id', authorize('SERVER'), (req, res) => {
  if (typeof req.body.approved !== 'boolean') return res.status(400).json({ error: 'Approval decision required.' });
  const row = approvals.decide(req.params.id, req.body.approved, req.user);
  if (!row) return res.status(409).json({ error: 'Request expired or already handled.' });
  res.json(row);
});
async function requireReportApproval(req, res, next) {
  if (req.user.role !== 'COUNTER') return next();
  try {
    const kind = req.path.slice(1);
    let approvalId = req.headers['x-report-approval'];
    // Already-open counter clients predate the approval API. Queue their direct
    // report request too, and allow a retry only after SERVER approves its scope.
    if (!approvalId) {
      approvalId = approvals.request(req.user, kind, req.query, req.socket.remoteAddress).id;
    }
    const permission = approvals.consume(approvalId, req.user, kind, req.query);
    if (!permission) {
      return res.status(403).json({
        code: 'REPORT_APPROVAL_REQUIRED',
        requestId: approvalId,
        error: 'Request sent to SERVER. Ask the server person to press OK, then click View or Print again. If no alert appears, refresh the SERVER screen once.'
      });
    }
    const approvedScope = approvals.scope(req.user, kind, req.query);
    req.query.counter = '';
    req.query.counter_no = approvedScope.reportCounterNo;
    await writeAuditLog({ user: req.user, action: 'SALE_REPORT_ACCESSED', entityType: 'REPORT', entityId: approvalId,
      details: { kind, system_no: req.user.system_no, counter_no: req.user.counter_no,
        from: permission.from, to: permission.to, report_counter_no: permission.reportCounterNo,
        report_type: permission.reportType, approved_by: permission.approvedBy, ip: req.socket.remoteAddress } });
    next();
  } catch (err) { res.status(403).json({ error: err.message }); }
}

router.get('/financial-years', authorize('SERVER', 'ADMIN'), async (_req, res) => {
  try {
    const [invoiceYears] = await db.query(
      `SELECT financial_year, MIN(DATE(created_at)) AS from_date, MAX(DATE(created_at)) AS to_date, COUNT(*) AS bill_count
       FROM invoices
       WHERE COALESCE(financial_year, '') <> ''
       GROUP BY financial_year`
    );
    const [inwardYears] = await db.query(
      `SELECT financial_year, MIN(DATE(created_at)) AS from_date, MAX(DATE(created_at)) AS to_date, COUNT(*) AS inward_count
       FROM inward_entries
       WHERE COALESCE(financial_year, '') <> ''
       GROUP BY financial_year`
    );

    const byYear = new Map(getFinancialYearOptions(8, 1).map((year) => [
      year.financialYear,
      { ...year, billCount: 0, inwardCount: 0, fromDate: year.from, toDate: year.to }
    ]));

    [...invoiceYears, ...inwardYears].forEach((row) => {
      const bounds = getFinancialYearBounds(row.financial_year);
      const current = byYear.get(bounds.financialYear) || {
        ...bounds,
        billCount: 0,
        inwardCount: 0,
        fromDate: bounds.from,
        toDate: bounds.to
      };
      current.billCount += Number(row.bill_count || 0);
      current.inwardCount += Number(row.inward_count || 0);
      current.fromDate = row.from_date && row.from_date < current.fromDate ? row.from_date : current.fromDate;
      current.toDate = row.to_date && row.to_date > current.toDate ? row.to_date : current.toDate;
      byYear.set(bounds.financialYear, current);
    });

    const currentFinancialYear = getFinancialYear();
    const years = Array.from(byYear.values()).sort((a, b) => b.financialYear.localeCompare(a.financialYear));
    res.json({ currentFinancialYear, years });
  } catch (err) {
    console.error('Financial year list failed:', err.message);
    res.status(500).json({ error: 'Unable to load financial years.' });
  }
});

router.get('/financial-archive', authorize('SERVER', 'ADMIN'), async (req, res) => {
  try {
    const bounds = getFinancialYearBounds(req.query.financial_year || getFinancialYear());
    const search = String(req.query.search || '').trim();
    const type = String(req.query.type || 'ALL').toUpperCase();
    const like = `%${search}%`;

    const includeBills = type === 'ALL' || type === 'BILLS';
    const includeInwards = type === 'ALL' || type === 'INWARDS';
    const billParams = search ? [bounds.financialYear, like, like, like, like] : [bounds.financialYear];
    const inwardParams = search ? [bounds.financialYear, like, like, like, like] : [bounds.financialYear];

    const [billRows] = includeBills ? await db.query(
      `SELECT invoice_no, financial_year, serial_no, DATE_FORMAT(created_at, '%Y-%m-%d') AS bill_date,
              TIME_FORMAT(created_at, '%H:%i:%s') AS bill_time, customer_name, customer_phone,
              grand_total, payment_mode, billing_counter, invoice_status, reprint_count, created_at
       FROM invoices
       WHERE financial_year = ?
         ${search ? `AND (invoice_no LIKE ? OR customer_name LIKE ? OR customer_phone LIKE ? OR billing_counter LIKE ?)` : ''}
       ORDER BY serial_no DESC, created_at DESC
       LIMIT 1000`,
      billParams
    ) : [[]];

    const [inwardRows] = includeInwards ? await db.query(
      `SELECT id, inward_no, financial_year, serial_no, DATE_FORMAT(created_at, '%Y-%m-%d') AS inward_date,
              supplier_name, supplier_invoice_no, supplier_invoice_date, grand_total, payment_mode,
              payment_status, posting_status, created_by, created_at
       FROM inward_entries
       WHERE financial_year = ?
         ${search ? `AND (inward_no LIKE ? OR supplier_name LIKE ? OR supplier_invoice_no LIKE ? OR created_by LIKE ?)` : ''}
       ORDER BY serial_no DESC, created_at DESC
       LIMIT 1000`,
      inwardParams
    ) : [[]];

    const [billTotals] = await db.query(
      `SELECT COUNT(*) AS bill_count,
              COALESCE(SUM(CASE WHEN invoice_status <> 'CANCELLED' THEN grand_total ELSE 0 END), 0) AS sales_total,
              COALESCE(SUM(CASE WHEN invoice_status <> 'CANCELLED' THEN gst_total ELSE 0 END), 0) AS gst_total,
              COALESCE(SUM(CASE WHEN invoice_status = 'CANCELLED' THEN 1 ELSE 0 END), 0) AS cancelled_count
       FROM invoices
       WHERE financial_year = ?`,
      [bounds.financialYear]
    );
    const [inwardTotals] = await db.query(
      `SELECT COUNT(*) AS inward_count,
              COALESCE(SUM(grand_total), 0) AS inward_total,
              COALESCE(SUM(gst_total), 0) AS inward_gst_total
       FROM inward_entries
       WHERE financial_year = ?`,
      [bounds.financialYear]
    );

    res.json({
      financialYear: bounds.financialYear,
      label: bounds.label,
      from: bounds.from,
      to: bounds.to,
      search,
      type,
      bills: billRows,
      inwards: inwardRows,
      totals: {
        resultBillCount: billRows.length,
        resultInwardCount: inwardRows.length,
        billCount: Number(billTotals[0]?.bill_count || 0),
        salesTotal: Number(billTotals[0]?.sales_total || 0),
        gstTotal: Number(billTotals[0]?.gst_total || 0),
        cancelledCount: Number(billTotals[0]?.cancelled_count || 0),
        inwardCount: Number(inwardTotals[0]?.inward_count || 0),
        inwardTotal: Number(inwardTotals[0]?.inward_total || 0),
        inwardGstTotal: Number(inwardTotals[0]?.inward_gst_total || 0)
      }
    });
  } catch (err) {
    console.error('Financial archive search failed:', err.message);
    res.status(500).json({ error: 'Unable to load financial year archive.' });
  }
});

router.get('/dashboard', authorize('SERVER', 'ADMIN'), async (_req, res) => {
  try {
    const date = todayIso();
    const nextDate = nextIsoDate(date);
    const [todayRows] = await db.query(
      `SELECT
         COUNT(*) AS bill_count,
         COALESCE(SUM(grand_total), 0) AS sales_total,
         COALESCE(SUM(gst_total), 0) AS gst_total,
         COALESCE(AVG(grand_total), 0) AS average_bill
       FROM invoices
       WHERE created_at >= ? AND created_at < ?
         AND invoice_status <> 'CANCELLED'`,
      [date, nextDate]
    );

    const [productRows] = await db.query(
      `SELECT
         COUNT(*) AS total_products,
         COALESCE(SUM(CASE WHEN stock_qty <= min_stock_alert THEN 1 ELSE 0 END), 0) AS low_stock_count
       FROM products`
    );

    const [counterRows] = await db.query(
      `SELECT billing_counter, COUNT(*) AS bill_count, COALESCE(SUM(grand_total), 0) AS sales_total
       FROM invoices
       WHERE created_at >= ? AND created_at < ?
         AND invoice_status <> 'CANCELLED'
       GROUP BY billing_counter
       ORDER BY billing_counter ASC`,
      [date, nextDate]
    );

    const [paymentRows] = await db.query(
      `SELECT payment_mode, COALESCE(SUM(amount), 0) AS sales_total
       FROM (
         SELECT ip.invoice_no, ip.payment_mode, ip.amount
         FROM invoice_payments ip
         INNER JOIN invoices i ON i.invoice_no = ip.invoice_no
         WHERE DATE(i.created_at) = ?
           AND i.invoice_status <> 'CANCELLED'
         UNION ALL
         SELECT i.invoice_no, i.payment_mode, i.grand_total AS amount
         FROM invoices i
         LEFT JOIN invoice_payments ip ON ip.invoice_no = i.invoice_no
         WHERE DATE(i.created_at) = ?
           AND i.invoice_status <> 'CANCELLED'
           AND ip.id IS NULL
       ) payments
       GROUP BY payment_mode`,
      [date, date]
    );

    const [topProductRows] = await db.query(
      `SELECT ii.product_name, SUM(ii.quantity) AS quantity, SUM(ii.quantity * ii.sale_price) AS sales_total
       FROM invoice_items ii
       INNER JOIN invoices i ON i.invoice_no = ii.invoice_no
       WHERE DATE(i.created_at) = ?
         AND i.invoice_status <> 'CANCELLED'
       GROUP BY ii.barcode, ii.product_name
       ORDER BY quantity DESC
       LIMIT 5`,
      [date]
    );

    const [lowStockRows] = await db.query(
      `SELECT product_name, barcode, stock_qty, min_stock_alert
       FROM products
       WHERE stock_qty <= min_stock_alert
       ORDER BY stock_qty ASC, product_name ASC
       LIMIT 10`
    );

    res.json({
      today: {
        date,
        billCount: Number(todayRows[0]?.bill_count || 0),
        salesTotal: Number(todayRows[0]?.sales_total || 0),
        gstTotal: Number(todayRows[0]?.gst_total || 0),
        averageBill: Number(todayRows[0]?.average_bill || 0)
      },
      products: {
        totalProducts: Number(productRows[0]?.total_products || 0),
        lowStockCount: Number(productRows[0]?.low_stock_count || 0)
      },
      counters: counterRows.map((row) => ({
        counter: row.billing_counter,
        billCount: Number(row.bill_count || 0),
        salesTotal: Number(row.sales_total || 0)
      })),
      payments: paymentRows.map((row) => ({
        mode: row.payment_mode,
        salesTotal: Number(row.sales_total || 0)
      })),
      topProducts: topProductRows.map((row) => ({
        productName: row.product_name,
        quantity: Number(row.quantity || 0),
        salesTotal: Number(row.sales_total || 0)
      })),
      lowStock: lowStockRows.map((row) => ({
        productName: row.product_name,
        barcode: row.barcode,
        stockQty: Number(row.stock_qty || 0),
        minStockAlert: Number(row.min_stock_alert || 0)
      }))
    });
  } catch (err) {
    console.error('Dashboard report failed:', err.message);
    res.status(500).json({ error: 'Unable to load dashboard report.' });
  }
});

router.get('/customer-phones', authorize('SERVER', 'ADMIN'), async (req, res) => {
  const { from, to } = req.query;
  const filtered = from !== undefined || to !== undefined;
  const validDate = value => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  };
  if (filtered && (!validDate(from) || !validDate(to) || from > to)) {
    return res.status(400).json({ error: 'Select a valid From Date and To Date.' });
  }
  try {
    const [customers] = await db.query(
      'SELECT phone, customer_name FROM customers ORDER BY updated_at DESC, id DESC'
    );
    const [invoices] = await db.query(
      `SELECT customer_phone AS phone, customer_name, COUNT(*) AS bill_count
       FROM invoices
       WHERE customer_phone IS NOT NULL AND customer_phone <> '' AND invoice_status <> 'CANCELLED'
       ${filtered ? 'AND created_at >= ? AND created_at < DATE_ADD(?, INTERVAL 1 DAY)' : ''}
       GROUP BY customer_phone, customer_name
       ORDER BY MAX(created_at) DESC, MAX(id) DESC`,
      filtered ? [from, to] : []
    );
    const contacts = new Map();
    for (const rows of [customers, invoices]) {
      for (const row of rows) {
        const digits = String(row.phone || '').replace(/\D/g, '');
        if (!/^(?:0|91|0091)?[6-9]\d{9}$/.test(digits)) continue;
        const phone = normalizePhone(digits);
        const name = String(row.customer_name || '').trim();
        const hasName = name && !/^walk[\s-]*in(?:\s+customer)?$/i.test(name);
        const contact = contacts.get(phone) || { phone, customer_name: '', bill_count: 0 };
        if (!contact.customer_name && hasName) contact.customer_name = name;
        contact.bill_count += Number(row.bill_count || 0);
        contacts.set(phone, contact);
      }
    }
    const rows = [...contacts.values()]
      .filter(contact => !filtered || contact.bill_count > 0)
      .sort((a, b) => a.phone.localeCompare(b.phone));
    res.set('Cache-Control', 'no-store');
    res.json({ rows, from: from ?? null, to: to ?? null });
  } catch (err) {
    console.error('Customer phone report failed:', err.code || err.name);
    res.status(500).json({ error: 'Unable to load customer phone numbers.' });
  }
});

router.get('/daily-sales', authorize('SERVER', 'ADMIN'), async (req, res) => {
  try {
    const from = normalizeDate(req.query.from || req.query.date);
    const to = normalizeDate(req.query.to || from, from);
    const counter = normalizeCounter(req.query.counter);
    const search = String(req.query.search || '').trim();
    const values = [from, to];
    let counterSql = '';
    let searchSql = '';

    if (counter) {
      counterSql = 'AND LOWER(TRIM(i.billing_counter)) = LOWER(?)';
      values.push(counter);
    }

    if (search) {
      searchSql = 'AND (i.invoice_no LIKE ? OR i.customer_phone LIKE ? OR i.customer_name LIKE ?)';
      const like = `%${search}%`;
      values.push(like, like, like);
    }

    const [rows] = await db.query(
      `SELECT
         i.invoice_no,
         DATE_FORMAT(i.created_at, '%d-%m-%Y') AS bill_date,
         TIME_FORMAT(i.created_at, '%H:%i') AS bill_time,
         i.customer_name,
         i.customer_phone,
         COALESCE(item_counts.item_count, 0) AS item_count,
         i.sub_total,
         i.gst_total,
         i.exchange_total,
         (i.sub_total + i.gst_total) AS sale_total,
         i.grand_total,
         i.payment_mode,
         i.billing_counter,
         i.billing_tier,
         i.tax_type,
         i.created_at
       FROM invoices i
       LEFT JOIN (
         SELECT invoice_no, COUNT(*) AS item_count
         FROM invoice_items
         GROUP BY invoice_no
       ) item_counts ON item_counts.invoice_no = i.invoice_no
       WHERE DATE(i.created_at) BETWEEN ? AND ?
       AND i.invoice_status <> 'CANCELLED'
       ${counterSql}
       ${searchSql}
       ORDER BY i.created_at DESC`,
      values
    );

    const totals = rows.reduce((acc, row) => ({
      billCount: acc.billCount + 1,
      itemCount: acc.itemCount + Number(row.item_count || 0),
      taxable: acc.taxable + Number(row.sub_total || 0),
      gst: acc.gst + Number(row.gst_total || 0),
      saleTotal: acc.saleTotal + Number(row.sale_total || 0),
      total: acc.total + Number(row.grand_total || 0),
      wholesaleSales: acc.wholesaleSales + (row.billing_tier === 'WHOLESALE' ? Number(row.grand_total || 0) : 0),
      exchangeBillCount: acc.exchangeBillCount + (Number(row.exchange_total || 0) > 0 ? 1 : 0),
      exchangeSaleTotal: acc.exchangeSaleTotal + (Number(row.exchange_total || 0) > 0 ? Number(row.sale_total || 0) : 0),
      exchangeLess: acc.exchangeLess + Number(row.exchange_total || 0),
      exchangeNetTotal: acc.exchangeNetTotal + (Number(row.exchange_total || 0) > 0 ? Number(row.grand_total || 0) : 0)
    }), { billCount: 0, itemCount: 0, taxable: 0, gst: 0, saleTotal: 0, total: 0, wholesaleSales: 0, exchangeBillCount: 0, exchangeSaleTotal: 0, exchangeLess: 0, exchangeNetTotal: 0 });

    res.json({ from, to, counter: counter || 'ALL', search, rows, totals });
  } catch (err) {
    console.error('Daily sales report failed:', err.message);
    res.status(500).json({ error: 'Unable to load daily sales report.' });
  }
});

router.get('/daily-sales/export', authorize('SERVER', 'ADMIN'), async (req, res) => {
  try {
    const from = normalizeDate(req.query.from || req.query.date);
    const to = normalizeDate(req.query.to || from, from);
    const counter = normalizeCounter(req.query.counter);
    const search = String(req.query.search || '').trim();
    const { rows, totals } = await getDailySalesForExport(from, to, counter, search);
    const headers = ['invoice_no', 'date', 'time', 'customer', 'phone', 'items', 'taxable', 'gst', 'sale_total', 'exchange_less', 'net_total', 'payment_mode', 'counter'];
    const csv = [
      csvLine(headers),
      ...rows.map((row) => csvLine([
        row.invoice_no,
        row.bill_date,
        row.bill_time,
        row.customer_name,
        row.customer_phone,
        row.item_count,
        row.sub_total,
        row.gst_total,
        row.sale_total,
        row.exchange_total,
        row.grand_total,
        row.payment_mode,
        row.billing_counter
      ])),
      '',
      csvLine(['TOTAL', '', '', '', '', totals.itemCount, totals.taxable, totals.gst, totals.saleTotal, totals.exchangeLess, totals.total, '', counter || 'ALL']),
      csvLine(['EXCHANGE BILLS', '', '', '', '', totals.exchangeBillCount, '', '', totals.exchangeSaleTotal, totals.exchangeLess, totals.exchangeNetTotal, '', counter || 'ALL'])
    ].join('\n');

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="badizo_daily_sales_${from}_to_${to}.csv"`);
    res.send(csv);
  } catch (err) {
    console.error('Daily sales export failed:', err.message);
    res.status(500).json({ error: 'Unable to export daily sales report.' });
  }
});

router.get('/reprints', authorize('SERVER', 'ADMIN'), async (req, res) => {
  try {
    const from = normalizeDate(req.query.from);
    const to = normalizeDate(req.query.to, from);
    const counter = normalizeCounter(req.query.counter);
    const search = String(req.query.search || '').trim();
    const values = [from, to];
    const filters = ['DATE(al.created_at) BETWEEN ? AND ?'];

    if (counter) {
      filters.push('i.billing_counter REGEXP ?');
      values.push(counterRegexForLabel(counter));
    }

    if (search) {
      filters.push(`(
        al.entity_id LIKE ?
        OR i.customer_name LIKE ?
        OR al.username LIKE ?
        OR al.print_mode LIKE ?
      )`);
      const like = `%${search}%`;
      values.push(like, like, like, like);
    }

    const [rows] = await db.query(
      `SELECT
         al.id,
         al.entity_id AS invoice_no,
         DATE_FORMAT(al.created_at, '%d-%m-%Y') AS reprint_date,
         TIME_FORMAT(al.created_at, '%H:%i:%s') AS reprint_time,
         al.created_at,
         al.username AS reprinted_by,
         al.print_mode AS print_mode,
         i.customer_name,
         i.grand_total,
         i.payment_mode,
         i.billing_counter,
         i.created_at AS invoice_created_at,
         i.reprint_count
       FROM (
         SELECT -id AS id, invoice_no AS entity_id, username, print_mode, created_at FROM invoice_reprints
         UNION ALL
         SELECT id, entity_id, username, COALESCE(JSON_UNQUOTE(JSON_EXTRACT(details, '$.print_mode')), 'Thermal'), created_at
         FROM audit_logs WHERE action='INVOICE_REPRINTED' AND entity_type='INVOICE'
       ) al
       LEFT JOIN invoices i ON i.invoice_no = al.entity_id
       WHERE ${filters.join(' AND ')}
       ORDER BY al.created_at DESC, al.id DESC`,
      values
    );

    const totals = rows.reduce((acc, row) => {
      const mode = row.print_mode === 'A4' ? 'A4' : 'Thermal';
      return {
        count: acc.count + 1,
        thermal: acc.thermal + (mode === 'Thermal' ? 1 : 0),
        a4: acc.a4 + (mode === 'A4' ? 1 : 0)
      };
    }, { count: 0, thermal: 0, a4: 0 });

    res.json({ from, to, counter: counter || 'ALL', rows, totals });
  } catch (err) {
    console.error('Reprint report failed:', err.message);
    res.status(500).json({ error: 'Unable to load reprint report.' });
  }
});

router.get('/counter-sale-slip', authorize('SERVER', 'ADMIN', 'COUNTER'), requireReportApproval, async (req, res) => {
  try {
    const date = normalizeDate(req.query.date, todayIso());
    const requestedCounter = normalizeCounterNoFromLabel(req.query.counter)
      || Number.parseInt(req.query.counter_no ?? req.query.counterNo, 10)
      || 0;
    const userCounter = Number.parseInt(req.user?.counter_no, 10) || 0;
    const counterNo = req.user?.role === 'COUNTER' && userCounter > 0
      ? userCounter
      : requestedCounter || userCounter || 1;

    const [counterRows] = await db.query(
      `SELECT
         payment_mode,
         COUNT(DISTINCT invoice_no) AS bill_count,
         COALESCE(SUM(amount), 0) AS total
       FROM (
         SELECT ip.invoice_no, ip.payment_mode, ip.amount
         FROM invoice_payments ip
         INNER JOIN invoices i ON i.invoice_no = ip.invoice_no
          WHERE DATE(i.created_at) = ?
            AND i.billing_counter REGEXP ?
            AND i.invoice_status <> 'CANCELLED'
         UNION ALL
         SELECT i.invoice_no, i.payment_mode, i.grand_total AS amount
         FROM invoices i
         LEFT JOIN invoice_payments ip ON ip.invoice_no = i.invoice_no
          WHERE DATE(i.created_at) = ?
            AND i.billing_counter REGEXP ?
            AND i.invoice_status <> 'CANCELLED'
            AND ip.id IS NULL
       ) payments
       GROUP BY payment_mode`,
      [date, counterRegexForNo(counterNo), date, counterRegexForNo(counterNo)]
    );

    const [counterBillRows] = await db.query(
      `SELECT COUNT(*) AS bill_count,
              COALESCE(SUM(CASE WHEN exchange_total > 0 THEN 1 ELSE 0 END), 0) AS exchange_bill_count,
              COALESCE(SUM(CASE WHEN exchange_total > 0 THEN sub_total + gst_total ELSE 0 END), 0) AS exchange_sale_total,
              COALESCE(SUM(exchange_total), 0) AS exchange_less,
              COALESCE(SUM(CASE WHEN exchange_total > 0 THEN grand_total ELSE 0 END), 0) AS exchange_net_total
       FROM invoices
        WHERE DATE(created_at) = ?
          AND billing_counter REGEXP ?
          AND invoice_status <> 'CANCELLED'`,
      [date, counterRegexForNo(counterNo)]
    );

    const [allRows] = await db.query(
      `SELECT
         payment_mode,
         COUNT(DISTINCT invoice_no) AS bill_count,
         COALESCE(SUM(amount), 0) AS total
       FROM (
         SELECT ip.invoice_no, ip.payment_mode, ip.amount
         FROM invoice_payments ip
         INNER JOIN invoices i ON i.invoice_no = ip.invoice_no
          WHERE DATE(i.created_at) = ?
            AND i.invoice_status <> 'CANCELLED'
         UNION ALL
         SELECT i.invoice_no, i.payment_mode, i.grand_total AS amount
         FROM invoices i
         LEFT JOIN invoice_payments ip ON ip.invoice_no = i.invoice_no
          WHERE DATE(i.created_at) = ?
            AND i.invoice_status <> 'CANCELLED'
            AND ip.id IS NULL
       ) payments
       GROUP BY payment_mode`,
      [date, date]
    );

    const [allBillRows] = await db.query(
      `SELECT COUNT(*) AS bill_count,
              COALESCE(SUM(CASE WHEN exchange_total > 0 THEN 1 ELSE 0 END), 0) AS exchange_bill_count,
              COALESCE(SUM(CASE WHEN exchange_total > 0 THEN sub_total + gst_total ELSE 0 END), 0) AS exchange_sale_total,
              COALESCE(SUM(exchange_total), 0) AS exchange_less,
              COALESCE(SUM(CASE WHEN exchange_total > 0 THEN grand_total ELSE 0 END), 0) AS exchange_net_total
       FROM invoices
        WHERE DATE(created_at) = ?
          AND invoice_status <> 'CANCELLED'`,
      [date]
    );

    const normalizePaymentTotals = (rows) => {
      const summary = {
        cashSale: 0,
        upiSale: 0,
        cardSale: 0,
        totalSale: 0,
        billCount: 0
      };

      rows.forEach((row) => {
        const mode = String(row.payment_mode || '').toUpperCase();
        const total = Number(row.total || 0);
        if (mode === 'UPI') summary.upiSale += total;
        else if (mode === 'CARD') summary.cardSale += total;
        else summary.cashSale += total;
        summary.totalSale += total;
        summary.billCount += Number(row.bill_count || 0);
      });

      return summary;
    };

    const counterTotals = normalizePaymentTotals(counterRows);
    counterTotals.billCount = Number(counterBillRows[0]?.bill_count || 0);
    counterTotals.exchangeBillCount = Number(counterBillRows[0]?.exchange_bill_count || 0);
    counterTotals.exchangeSaleTotal = Number(counterBillRows[0]?.exchange_sale_total || 0);
    counterTotals.exchangeLess = Number(counterBillRows[0]?.exchange_less || 0);
    counterTotals.exchangeNetTotal = Number(counterBillRows[0]?.exchange_net_total || 0);
    const allTotals = normalizePaymentTotals(allRows);
    allTotals.billCount = Number(allBillRows[0]?.bill_count || 0);
    allTotals.exchangeBillCount = Number(allBillRows[0]?.exchange_bill_count || 0);
    allTotals.exchangeSaleTotal = Number(allBillRows[0]?.exchange_sale_total || 0);
    allTotals.exchangeLess = Number(allBillRows[0]?.exchange_less || 0);
    allTotals.exchangeNetTotal = Number(allBillRows[0]?.exchange_net_total || 0);

    res.json({
      date,
      counterNo,
      counter: counterTotals,
      allCounters: req.user.role === 'COUNTER' ? null : allTotals
    });
  } catch (err) {
    console.error('Counter sale slip failed:', err.message);
    res.status(500).json({ error: 'Unable to load counter sale slip.' });
  }
});

router.get('/pos-sale-report', authorize('SERVER', 'ADMIN', 'COUNTER'), requireReportApproval, async (req, res) => {
  try {
    const from = normalizeDate(req.query.from || req.query.date, todayIso());
    const to = normalizeDate(req.query.to || from, from);
    const { start, end, nextEnd } = dateRangeBounds(from, to);
    const reportType = String(req.query.report_type || 'ALL').toUpperCase() === 'GST' ? 'GST' : 'ALL';
    const requestedCounter = normalizeCounterNoFromLabel(req.query.counter) || Number.parseInt(req.query.counter_no, 10) || 0;
    const counterNo = requestedCounter >= 1 && requestedCounter <= 6 ? requestedCounter : 0;
    const counter = counterNo > 0 ? `Counter ${counterNo}` : '';
    const paymentValues = [start, nextEnd];
    const invoiceValues = [start, nextEnd];
    const gstValues = [start, nextEnd];
    let counterSql = '';

    if (counter) {
      counterSql = 'AND i.billing_counter REGEXP ?';
      const counterRegex = counterRegexForLabel(counter);
      paymentValues.push(counterRegex);
      invoiceValues.push(counterRegex);
      gstValues.push(counterRegex);
    }

    const [paymentRows] = await db.query(
      `SELECT invoice_no, payment_mode, amount, grand_total
       FROM (
         SELECT ip.invoice_no, ip.payment_mode, ip.amount, i.grand_total
         FROM invoice_payments ip
         INNER JOIN invoices i ON i.invoice_no = ip.invoice_no
         WHERE i.created_at >= ? AND i.created_at < ?
           AND i.invoice_status <> 'CANCELLED'
           ${counterSql}
         UNION ALL
         SELECT i.invoice_no, i.payment_mode, i.grand_total AS amount, i.grand_total
         FROM invoices i
         LEFT JOIN invoice_payments ip ON ip.invoice_no = i.invoice_no
         WHERE i.created_at >= ? AND i.created_at < ?
           AND i.invoice_status <> 'CANCELLED'
           AND ip.id IS NULL
           ${counterSql}
       ) payments
       ORDER BY invoice_no`,
      counter ? [...paymentValues, ...paymentValues] : [start, nextEnd, start, nextEnd]
    );

    const [invoiceRows] = await db.query(
      `SELECT
         COUNT(*) AS bill_count,
         COALESCE(SUM(sub_total), 0) AS taxable_total,
         COALESCE(SUM(gst_total), 0) AS gst_total,
         COALESCE(SUM(sub_total + gst_total), 0) AS sale_total,
         COALESCE(SUM(exchange_total), 0) AS exchange_total,
         COALESCE(SUM(loyalty_redeemed_amount), 0) AS loyalty_redeemed_total,
         COALESCE(SUM(grand_total), 0) AS net_total,
         COALESCE(SUM(grand_total + exchange_total + loyalty_redeemed_amount - sub_total - gst_total), 0) AS round_off_total,
         COALESCE(SUM(CASE WHEN exchange_total > 0 THEN 1 ELSE 0 END), 0) AS exchange_bill_count,
         COALESCE(SUM(CASE WHEN exchange_total > 0 THEN sub_total + gst_total ELSE 0 END), 0) AS exchange_sale_total,
         COALESCE(SUM(CASE WHEN exchange_total > 0 THEN grand_total ELSE 0 END), 0) AS exchange_net_total
       FROM invoices i
       WHERE i.created_at >= ? AND i.created_at < ?
         AND i.invoice_status <> 'CANCELLED'
         ${counterSql}`,
      invoiceValues
    );

    const [billRangeRows] = await db.query(
      `SELECT
         (
           SELECT first_bill.invoice_no
           FROM invoices first_bill
           WHERE first_bill.created_at >= ? AND first_bill.created_at < ?
             AND first_bill.invoice_status <> 'CANCELLED'
             ${counter ? 'AND first_bill.billing_counter REGEXP ?' : ''}
           ORDER BY first_bill.created_at ASC, first_bill.id ASC
           LIMIT 1
         ) AS starting_invoice_no,
         (
           SELECT last_bill.invoice_no
           FROM invoices last_bill
           WHERE last_bill.created_at >= ? AND last_bill.created_at < ?
             AND last_bill.invoice_status <> 'CANCELLED'
             ${counter ? 'AND last_bill.billing_counter REGEXP ?' : ''}
           ORDER BY last_bill.created_at DESC, last_bill.id DESC
           LIMIT 1
         ) AS ending_invoice_no`,
      counter ? [start, nextEnd, counterRegexForLabel(counter), start, nextEnd, counterRegexForLabel(counter)] : [start, nextEnd, start, nextEnd]
    );

    const [gstRows] = await db.query(
      `SELECT
         ii.gst_percent,
         COUNT(DISTINCT i.invoice_no) AS bill_count,
         COALESCE(SUM(ii.quantity), 0) AS quantity,
         COALESCE(SUM((ii.sale_price * ii.quantity) - ii.cgst_amount - ii.sgst_amount - ii.igst_amount), 0) AS taxable,
         COALESCE(SUM(ii.cgst_amount), 0) AS cgst,
         COALESCE(SUM(ii.sgst_amount), 0) AS sgst,
         COALESCE(SUM(ii.igst_amount), 0) AS igst,
         COALESCE(SUM(ii.sale_price * ii.quantity), 0) AS total
       FROM invoice_items ii
       INNER JOIN invoices i ON i.invoice_no = ii.invoice_no
       WHERE i.created_at >= ? AND i.created_at < ?
         AND i.invoice_status <> 'CANCELLED'
         ${counterSql}
       GROUP BY ii.gst_percent
       ORDER BY ii.gst_percent ASC`,
      gstValues
    );

    const paymentTotals = {
      cash: 0,
      upi: 0,
      card: 0,
      other: 0,
      total: 0
    };

    const paymentsByInvoice = paymentRows.reduce((map, row) => {
      const invoiceNo = String(row.invoice_no || '');
      if (!map.has(invoiceNo)) map.set(invoiceNo, []);
      map.get(invoiceNo).push(row);
      return map;
    }, new Map());

    paymentsByInvoice.forEach((rows) => {
      const invoiceTotal = Number(rows[0]?.grand_total || 0);
      const recordedTotal = rows.reduce((sum, row) => sum + Number(row.amount || 0), 0);
      let allocated = 0;
      rows.forEach((row, index) => {
        const amount = index === rows.length - 1
          ? invoiceTotal - allocated
          : (recordedTotal > 0 ? invoiceTotal * Number(row.amount || 0) / recordedTotal : 0);
        allocated += amount;
        const mode = String(row.payment_mode || '').toUpperCase();
        if (mode === 'UPI') paymentTotals.upi += amount;
        else if (mode === 'CARD') paymentTotals.card += amount;
        else if (mode === 'CASH') paymentTotals.cash += amount;
        else paymentTotals.other += amount;
      });
      paymentTotals.total += invoiceTotal;
    });

    const baseGstSlabs = [0, 3, 5, 18, 40];
    const rowsByRate = new Map(gstRows.map((row) => [Number(row.gst_percent || 0), row]));
    const allRates = [...new Set([...baseGstSlabs, ...gstRows.map((row) => Number(row.gst_percent || 0))])]
      .sort((a, b) => a - b);
    const gst = allRates.map((rate) => {
      const row = rowsByRate.get(rate) || {};
      const cgst = Number(row.cgst || 0);
      const sgst = Number(row.sgst || 0);
      const igst = Number(row.igst || 0);
      return {
        gstPercent: rate,
        billCount: Number(row.bill_count || 0),
        quantity: Number(row.quantity || 0),
        taxable: Number(row.taxable || 0),
        cgst,
        sgst,
        igst,
        gst: cgst + sgst + igst,
        total: Number(row.total || 0)
      };
    });

    const totals = {
      billCount: Number(invoiceRows[0]?.bill_count || 0),
      startingInvoiceNo: billRangeRows[0]?.starting_invoice_no || '',
      endingInvoiceNo: billRangeRows[0]?.ending_invoice_no || '',
      taxable: Number(invoiceRows[0]?.taxable_total || 0),
      gst: Number(invoiceRows[0]?.gst_total || 0),
      saleTotal: Number(invoiceRows[0]?.sale_total || 0),
      exchangeTotal: Number(invoiceRows[0]?.exchange_total || 0),
      loyaltyRedeemedTotal: Number(invoiceRows[0]?.loyalty_redeemed_total || 0),
      roundOffTotal: Number(invoiceRows[0]?.round_off_total || 0),
      exchangeBillCount: Number(invoiceRows[0]?.exchange_bill_count || 0),
      exchangeSaleTotal: Number(invoiceRows[0]?.exchange_sale_total || 0),
      exchangeNetTotal: Number(invoiceRows[0]?.exchange_net_total || 0),
      netTotal: Number(invoiceRows[0]?.net_total || 0)
    };

    res.json({
      from,
      to,
      reportType,
      counter: counter || 'ALL',
      paymentTotals,
      gst,
      totals
    });
  } catch (err) {
    console.error('POS sale report failed:', err.message);
    res.status(500).json({ error: 'Unable to load POS sale report.' });
  }
});

router.get('/counter-handover', authorize('SERVER', 'ADMIN'), async (req, res) => {
  try {
    const from = normalizeDate(req.query.from || req.query.date);
    const to = normalizeDate(req.query.to || from, from);
    const counterNo = normalizeCounterNoFromLabel(req.query.counter);
    const values = [from, to];
    let counterSql = '';

    if (counterNo > 0) {
      counterSql = 'AND counter_no = ?';
      values.push(counterNo);
    }

    const [rows] = await db.query(
      `SELECT
         id,
         closing_date,
         counter_no,
         sheet_no,
         opening_cash,
         counter_sales,
         all_counter_sales,
         cash_sales,
         upi_sales,
         card_sales,
         dr_total,
         cr_total,
         notes_total,
         cash_balance,
         variance_amount,
         handed_over_by,
         taken_over_by,
         updated_at
       FROM counter_handover_sheets
       WHERE closing_date BETWEEN ? AND ?
       ${counterSql}
       ORDER BY closing_date DESC, counter_no ASC`,
      values
    );

    let entryRows = [];
    let denominationRows = [];
    if (rows.length) {
      const sheetIds = rows.map((row) => row.id);
      [entryRows] = await db.query(
        `SELECT sheet_id, line_no, entry_type, details, remarks, direction, amount
         FROM counter_handover_entries
         WHERE sheet_id IN (?)
         ORDER BY sheet_id ASC, line_no ASC, id ASC`,
        [sheetIds]
      );
      [denominationRows] = await db.query(
        `SELECT sheet_id, denomination_label, denomination_value, quantity, amount
         FROM counter_handover_denominations
         WHERE sheet_id IN (?)
         ORDER BY sheet_id ASC, denomination_value DESC`,
        [sheetIds]
      );
    }

    const entriesBySheet = entryRows.reduce((acc, row) => {
      const key = Number(row.sheet_id);
      if (!acc[key]) acc[key] = [];
      acc[key].push(row);
      return acc;
    }, {});
    const denominationsBySheet = denominationRows.reduce((acc, row) => {
      const key = Number(row.sheet_id);
      if (!acc[key]) acc[key] = [];
      acc[key].push(row);
      return acc;
    }, {});
    const sheets = rows.map((row) => ({
      ...row,
      entries: entriesBySheet[Number(row.id)] || [],
      denominations: denominationsBySheet[Number(row.id)] || []
    }));

    const totals = rows.reduce((acc, row) => ({
      sheets: acc.sheets + 1,
      counterSales: acc.counterSales + Number(row.counter_sales || 0),
      dr: acc.dr + Number(row.dr_total || 0),
      cr: acc.cr + Number(row.cr_total || 0),
      cashBalance: acc.cashBalance + Number(row.cash_balance || 0),
      difference: acc.difference + Number(row.variance_amount || 0)
    }), { sheets: 0, counterSales: 0, dr: 0, cr: 0, cashBalance: 0, difference: 0 });

    res.json({ from, to, counter: counterNo > 0 ? `Counter ${counterNo}` : 'ALL', rows: sheets, totals });
  } catch (err) {
    console.error('Counter handover report failed:', err.message);
    res.status(500).json({ error: 'Unable to load counter handover report.' });
  }
});

async function getDailySalesForExport(from, to, counter, search = '') {
  const values = [from, to];
  let counterSql = '';
  let searchSql = '';
  if (counter) {
    counterSql = 'AND LOWER(TRIM(i.billing_counter)) = LOWER(?)';
    values.push(counter);
  }
  if (search) {
    searchSql = 'AND (i.invoice_no LIKE ? OR i.customer_phone LIKE ? OR i.customer_name LIKE ?)';
    const like = `%${search}%`;
    values.push(like, like, like);
  }

  const [rows] = await db.query(
    `SELECT
       i.invoice_no,
       DATE_FORMAT(i.created_at, '%d-%m-%Y') AS bill_date,
       TIME_FORMAT(i.created_at, '%H:%i') AS bill_time,
       i.customer_name,
       i.customer_phone,
       COALESCE(item_counts.item_count, 0) AS item_count,
       i.sub_total,
       i.gst_total,
       i.exchange_total,
       (i.sub_total + i.gst_total) AS sale_total,
       i.grand_total,
       i.payment_mode,
       i.billing_counter,
       i.created_at
     FROM invoices i
     LEFT JOIN (
       SELECT invoice_no, COUNT(*) AS item_count
       FROM invoice_items
       GROUP BY invoice_no
     ) item_counts ON item_counts.invoice_no = i.invoice_no
     WHERE DATE(i.created_at) BETWEEN ? AND ?
     AND i.invoice_status <> 'CANCELLED'
     ${counterSql}
     ${searchSql}
     ORDER BY i.created_at DESC`,
    values
  );

  const totals = rows.reduce((acc, row) => ({
    billCount: acc.billCount + 1,
    itemCount: acc.itemCount + Number(row.item_count || 0),
    taxable: acc.taxable + Number(row.sub_total || 0),
    gst: acc.gst + Number(row.gst_total || 0),
    saleTotal: acc.saleTotal + Number(row.sale_total || 0),
    exchangeLess: acc.exchangeLess + Number(row.exchange_total || 0),
    total: acc.total + Number(row.grand_total || 0),
    exchangeBillCount: acc.exchangeBillCount + (Number(row.exchange_total || 0) > 0 ? 1 : 0),
    exchangeSaleTotal: acc.exchangeSaleTotal + (Number(row.exchange_total || 0) > 0 ? Number(row.sale_total || 0) : 0),
    exchangeNetTotal: acc.exchangeNetTotal + (Number(row.exchange_total || 0) > 0 ? Number(row.grand_total || 0) : 0)
  }), { billCount: 0, itemCount: 0, taxable: 0, gst: 0, saleTotal: 0, exchangeLess: 0, total: 0, exchangeBillCount: 0, exchangeSaleTotal: 0, exchangeNetTotal: 0 });

  return { rows, totals };
}

router.get('/gst-hsn', authorize('SERVER', 'ADMIN'), async (req, res) => {
  try {
    const from = normalizeDate(req.query.from, todayIso());
    const to = normalizeDate(req.query.to, from);
    const [rows] = await db.query(
       `SELECT
          COALESCE(NULLIF(ii.hsn_code, ''), NULLIF(p.hsn_code, ''), '') AS hsn_code,
          COALESCE(NULLIF(p.product_code, ''), ii.barcode, '') AS product_code,
          COALESCE(NULLIF(ii.product_name, ''), NULLIF(p.product_name, ''), '') AS product_name,
          ii.gst_percent,
          SUM(ii.quantity) AS quantity,
          SUM(ii.quantity * ii.sale_price) AS gross_total,
         SUM(ii.cgst_amount) AS cgst,
         SUM(ii.sgst_amount) AS sgst,
         SUM(ii.igst_amount) AS igst
       FROM invoice_items ii
       INNER JOIN invoices i ON i.invoice_no = ii.invoice_no
       LEFT JOIN products p ON p.barcode = ii.barcode
       WHERE DATE(i.created_at) BETWEEN ? AND ?
         AND i.invoice_status <> 'CANCELLED'
       GROUP BY
         COALESCE(NULLIF(ii.hsn_code, ''), NULLIF(p.hsn_code, ''), ''),
         COALESCE(NULLIF(p.product_code, ''), ii.barcode, ''),
         COALESCE(NULLIF(ii.product_name, ''), NULLIF(p.product_name, ''), ''),
         ii.gst_percent
       ORDER BY hsn_code ASC, ii.gst_percent ASC, product_name ASC`,
      [from, to]
    );

    res.json({ from, to, rows });
  } catch (err) {
    console.error('GST HSN report failed:', err.message);
    res.status(500).json({ error: 'Unable to load GST HSN report.' });
  }
});

router.get('/gst-hsn/product-details', authorize('SERVER', 'ADMIN'), async (req, res) => {
  try {
    const from = normalizeDate(req.query.from, todayIso());
    const to = normalizeDate(req.query.to, from);
    const search = String(req.query.search || '').trim();

    if (!search) {
      return res.json({
        from,
        to,
        search,
        rows: [],
        totals: { quantity: 0, gross: 0, cgst: 0, sgst: 0, igst: 0 }
      });
    }

    const like = `%${search}%`;
    const [rows] = await db.query(
      `SELECT
         DATE_FORMAT(i.created_at, '%Y-%m-%d') AS sale_date,
         TIME_FORMAT(i.created_at, '%H:%i:%s') AS sale_time,
         i.invoice_no,
         i.billing_counter,
         ii.barcode,
         COALESCE(NULLIF(p.product_code, ''), ii.barcode, '') AS product_code,
         COALESCE(NULLIF(ii.product_name, ''), NULLIF(p.product_name, ''), '') AS product_name,
         COALESCE(NULLIF(ii.hsn_code, ''), NULLIF(p.hsn_code, ''), '') AS hsn_code,
         ii.gst_percent,
         ii.quantity,
         ii.sale_price,
         (ii.quantity * ii.sale_price) AS gross_total,
         ii.cgst_amount AS cgst,
         ii.sgst_amount AS sgst,
         ii.igst_amount AS igst
       FROM invoice_items ii
       INNER JOIN invoices i ON i.invoice_no = ii.invoice_no
       LEFT JOIN products p ON p.barcode = ii.barcode
       WHERE DATE(i.created_at) BETWEEN ? AND ?
         AND i.invoice_status <> 'CANCELLED'
         AND (
           ii.barcode LIKE ?
           OR COALESCE(p.product_code, '') LIKE ?
           OR COALESCE(ii.product_name, '') LIKE ?
           OR COALESCE(p.product_name, '') LIKE ?
         )
       ORDER BY i.created_at DESC, i.invoice_no DESC, ii.id DESC
       LIMIT 500`,
      [from, to, like, like, like, like]
    );

    const totals = rows.reduce((acc, row) => ({
      quantity: acc.quantity + Number(row.quantity || 0),
      gross: acc.gross + Number(row.gross_total || 0),
      cgst: acc.cgst + Number(row.cgst || 0),
      sgst: acc.sgst + Number(row.sgst || 0),
      igst: acc.igst + Number(row.igst || 0)
    }), { quantity: 0, gross: 0, cgst: 0, sgst: 0, igst: 0 });

    res.json({ from, to, search, rows, totals });
  } catch (err) {
    console.error('GST HSN product details failed:', err.message);
    res.status(500).json({ error: 'Unable to load GST HSN product details.' });
  }
});

router.get('/product-sales', authorize('SERVER', 'ADMIN'), async (req, res) => {
  try {
    const from = normalizeDate(req.query.from, todayIso());
    const to = normalizeDate(req.query.to, from);
    const search = String(req.query.search || '').trim();

    if (!search) {
      return res.json({
        from,
        to,
        search,
        rows: [],
        totals: { bills: 0, quantity: 0, gross: 0, cash: 0, upi: 0, card: 0, other: 0 }
      });
    }

    const like = `%${search}%`;
    const [rows] = await db.query(
      `SELECT
         DATE_FORMAT(i.created_at, '%Y-%m-%d') AS sale_date,
         TIME_FORMAT(i.created_at, '%H:%i:%s') AS sale_time,
         i.invoice_no,
         i.billing_counter,
         i.payment_mode,
         ii.barcode,
         COALESCE(NULLIF(p.product_code, ''), ii.barcode, '') AS product_code,
         COALESCE(NULLIF(ii.product_name, ''), NULLIF(p.product_name, ''), '') AS product_name,
         ii.quantity,
         ii.sale_price,
         (ii.quantity * ii.sale_price) AS gross_total,
         COALESCE(pay.cash_amount, CASE WHEN UPPER(i.payment_mode) = 'CASH' THEN i.grand_total ELSE 0 END, 0) AS cash_amount,
         COALESCE(pay.upi_amount, CASE WHEN UPPER(i.payment_mode) = 'UPI' THEN i.grand_total ELSE 0 END, 0) AS upi_amount,
         COALESCE(pay.card_amount, CASE WHEN UPPER(i.payment_mode) = 'CARD' THEN i.grand_total ELSE 0 END, 0) AS card_amount,
         COALESCE(pay.other_amount, CASE WHEN UPPER(i.payment_mode) NOT IN ('CASH', 'UPI', 'CARD') THEN i.grand_total ELSE 0 END, 0) AS other_amount
       FROM invoice_items ii
       INNER JOIN invoices i ON i.invoice_no = ii.invoice_no
       LEFT JOIN products p ON p.barcode = ii.barcode
       LEFT JOIN (
         SELECT
           invoice_no,
           SUM(CASE WHEN UPPER(payment_mode) = 'CASH' THEN amount ELSE 0 END) AS cash_amount,
           SUM(CASE WHEN UPPER(payment_mode) = 'UPI' THEN amount ELSE 0 END) AS upi_amount,
           SUM(CASE WHEN UPPER(payment_mode) = 'CARD' THEN amount ELSE 0 END) AS card_amount,
           SUM(CASE WHEN UPPER(payment_mode) NOT IN ('CASH', 'UPI', 'CARD') THEN amount ELSE 0 END) AS other_amount
         FROM invoice_payments
         GROUP BY invoice_no
       ) pay ON pay.invoice_no = i.invoice_no
       WHERE DATE(i.created_at) BETWEEN ? AND ?
         AND i.invoice_status <> 'CANCELLED'
         AND (
           ii.barcode LIKE ?
           OR COALESCE(p.product_code, '') LIKE ?
           OR COALESCE(ii.product_name, '') LIKE ?
           OR COALESCE(p.product_name, '') LIKE ?
         )
       ORDER BY i.created_at DESC, i.invoice_no DESC, ii.id DESC
       LIMIT 1000`,
      [from, to, like, like, like, like]
    );

    const billSet = new Set();
    const totals = rows.reduce((acc, row) => {
      billSet.add(row.invoice_no);
      return {
        bills: billSet.size,
        quantity: acc.quantity + Number(row.quantity || 0),
        gross: acc.gross + Number(row.gross_total || 0),
        cash: acc.cash + Number(row.cash_amount || 0),
        upi: acc.upi + Number(row.upi_amount || 0),
        card: acc.card + Number(row.card_amount || 0),
        other: acc.other + Number(row.other_amount || 0)
      };
    }, { bills: 0, quantity: 0, gross: 0, cash: 0, upi: 0, card: 0, other: 0 });

    res.json({ from, to, search, rows, totals });
  } catch (err) {
    console.error('Product sales report failed:', err.message);
    res.status(500).json({ error: 'Unable to load product sales report.' });
  }
});

router.get('/monthly-sales', authorize('SERVER', 'ADMIN'), async (req, res) => {
  try {
    const currentFinancialYear = getFinancialYearBounds(getFinancialYear());
    const from = normalizeDate(req.query.from, currentFinancialYear.from);
    const to = normalizeDate(req.query.to, todayIso());
    const { start, end, nextEnd } = dateRangeBounds(from, to);
    const [rows] = await db.query(
      `SELECT DATE_FORMAT(created_at, '%Y-%m') AS sale_month,
              COUNT(*) AS bill_count,
              COALESCE(SUM(sub_total), 0) AS taxable,
              COALESCE(SUM(gst_total), 0) AS gst,
              COALESCE(SUM(grand_total), 0) AS total
       FROM invoices
       WHERE created_at >= ? AND created_at < ? AND invoice_status <> 'CANCELLED'
       GROUP BY DATE_FORMAT(created_at, '%Y-%m')
       ORDER BY sale_month ASC`,
      [start, nextEnd]
    );
    res.json({ from: start, to: end, rows });
  } catch (err) {
    console.error('Monthly sales report failed:', err.message);
    res.status(500).json({ error: 'Unable to load monthly sales report.' });
  }
});

router.get('/stock', authorize('SERVER', 'ADMIN'), async (req, res) => {
  try {
    const lowOnly = String(req.query.low_only || '') === '1';
    const search = String(req.query.search || '').trim();
    const includeAll = String(req.query.all || '') === '1';
    const filters = [];
    const values = [];
    if (lowOnly) filters.push('stock_qty <= min_stock_alert');
    if (search) {
      filters.push('(barcode LIKE ? OR product_code LIKE ? OR product_name LIKE ? OR hsn_code LIKE ?)');
      const like = `%${search}%`;
      values.push(like, like, like, like);
    }
    const whereSql = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
    const limitSql = includeAll ? '' : 'LIMIT 1000';
    const [rows] = await db.query(
      `SELECT barcode, product_code, product_name, hsn_code, gst_percent, purchase_price, sale_price, stock_qty, min_stock_alert,
              stock_qty * purchase_price AS stock_value
       FROM products
       ${whereSql}
       ORDER BY product_name ASC
       ${limitSql}`,
      values
    );
    res.json(rows);
  } catch (err) {
    console.error('Stock report failed:', err.message);
    res.status(500).json({ error: 'Unable to load stock report.' });
  }
});

router.get('/top-products', authorize('SERVER', 'ADMIN'), async (req, res) => {
  try {
    const from = normalizeDate(req.query.from, todayIso());
    const to = normalizeDate(req.query.to, from);
    const direction = String(req.query.direction || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
    const search = String(req.query.search || '').trim();
    const values = [from, to];
    let searchSql = '';
    if (search) {
      searchSql = 'AND (ii.barcode LIKE ? OR ii.product_name LIKE ?)';
      const like = `%${search}%`;
      values.push(like, like);
    }
    const [rows] = await db.query(
      `SELECT ii.barcode, ii.product_name, SUM(ii.quantity) AS quantity, SUM(ii.quantity * ii.sale_price) AS total
       FROM invoice_items ii
       INNER JOIN invoices i ON i.invoice_no = ii.invoice_no
       WHERE DATE(i.created_at) BETWEEN ? AND ? AND i.invoice_status <> 'CANCELLED'
       ${searchSql}
       GROUP BY ii.barcode, ii.product_name
       ORDER BY quantity ${direction}
       LIMIT 50`,
      values
    );
    res.json({ from, to, rows });
  } catch (err) {
    console.error('Top products report failed:', err.message);
    res.status(500).json({ error: 'Unable to load product movement report.' });
  }
});

router.get('/tax-summary', authorize('SERVER', 'ADMIN'), async (req, res) => {
  try {
    const from = normalizeDate(req.query.from, todayIso());
    const to = normalizeDate(req.query.to, from);
    const [rows] = await db.query(
      `SELECT ii.gst_percent,
              SUM(ii.quantity * ii.sale_price) AS gross_total,
              SUM(ii.cgst_amount) AS cgst,
              SUM(ii.sgst_amount) AS sgst,
              SUM(ii.igst_amount) AS igst
       FROM invoice_items ii
       INNER JOIN invoices i ON i.invoice_no = ii.invoice_no
       WHERE DATE(i.created_at) BETWEEN ? AND ? AND i.invoice_status <> 'CANCELLED'
       GROUP BY ii.gst_percent
       ORDER BY ii.gst_percent ASC`,
      [from, to]
    );
    res.json({ from, to, rows });
  } catch (err) {
    console.error('Tax summary failed:', err.message);
    res.status(500).json({ error: 'Unable to load tax summary.' });
  }
});

router.get('/exchange-bills', authorize('SERVER', 'ADMIN'), async (req, res) => {
  try {
    const from = normalizeDate(req.query.from, todayIso());
    const to = normalizeDate(req.query.to, from);
    const counter = normalizeCounter(req.query.counter);
    const search = String(req.query.search || '').trim();
    const values = [from, to];
    let counterSql = '';
    let searchSql = '';

    if (counter) {
      counterSql = 'AND i.billing_counter REGEXP ?';
      values.push(counterRegexForLabel(counter));
    }
    if (search) {
      searchSql = 'AND (i.invoice_no LIKE ? OR i.customer_name LIKE ? OR i.customer_phone LIKE ?)';
      const like = `%${search}%`;
      values.push(like, like, like);
    }

    const [rows] = await db.query(
      `SELECT
         i.invoice_no,
         DATE_FORMAT(i.created_at, '%d-%m-%Y') AS bill_date,
         TIME_FORMAT(i.created_at, '%H:%i') AS bill_time,
         i.customer_name,
         i.customer_phone,
         i.payment_mode,
         i.billing_counter,
         i.sub_total,
         i.gst_total,
         (i.sub_total + i.gst_total) AS sale_total,
         i.exchange_total,
         i.grand_total,
         i.cash_received,
         i.change_returned,
         i.exchange_items_json,
         COALESCE(item_counts.item_count, 0) AS item_count,
         COALESCE(exchange_counts.exchange_item_count, 0) AS exchange_item_count
       FROM invoices i
       LEFT JOIN (
         SELECT invoice_no, COUNT(*) AS item_count
         FROM invoice_items
         GROUP BY invoice_no
       ) item_counts ON item_counts.invoice_no = i.invoice_no
       LEFT JOIN (
         SELECT invoice_no, JSON_LENGTH(exchange_items_json) AS exchange_item_count
         FROM invoices
         WHERE exchange_total > 0
       ) exchange_counts ON exchange_counts.invoice_no = i.invoice_no
       WHERE DATE(i.created_at) BETWEEN ? AND ?
         AND i.invoice_status <> 'CANCELLED'
         AND i.exchange_total > 0
       ${counterSql}
       ${searchSql}
       ORDER BY i.created_at DESC`,
      values
    );

    const normalizedRows = rows.map((row) => {
      let exchangeItems = [];
      try {
        exchangeItems = Array.isArray(row.exchange_items_json)
          ? row.exchange_items_json
          : JSON.parse(row.exchange_items_json || '[]');
      } catch (err) {
        exchangeItems = [];
      }
      return {
        ...row,
        exchange_items: exchangeItems,
        exchange_item_count: Number(row.exchange_item_count || exchangeItems.length || 0)
      };
    });

    const totals = normalizedRows.reduce((acc, row) => ({
      billCount: acc.billCount + 1,
      itemCount: acc.itemCount + Number(row.item_count || 0),
      exchangeItemCount: acc.exchangeItemCount + Number(row.exchange_item_count || 0),
      saleTotal: acc.saleTotal + Number(row.sale_total || 0),
      exchangeTotal: acc.exchangeTotal + Number(row.exchange_total || 0),
      netTotal: acc.netTotal + Number(row.grand_total || 0)
    }), { billCount: 0, itemCount: 0, exchangeItemCount: 0, saleTotal: 0, exchangeTotal: 0, netTotal: 0 });

    res.json({ from, to, counter: counter || 'ALL', search, rows: normalizedRows, totals });
  } catch (err) {
    console.error('Exchange report failed:', err.message);
    res.status(500).json({ error: 'Unable to load exchange bills report.' });
  }
});

router.get('/gstr1', authorize('SERVER', 'ADMIN'), async (req, res) => {
  try {
    const from = normalizeDate(req.query.from, todayIso());
    const to = normalizeDate(req.query.to, from);

    const [b2b] = await db.query(
      `SELECT
         i.customer_gstin,
         COALESCE(i.customer_company_name, i.customer_name, 'Customer') AS customer_name,
         i.invoice_no,
         DATE_FORMAT(i.created_at, '%d-%m-%Y') AS invoice_date,
         i.tax_type,
         ii.gst_percent,
         SUM((ii.quantity * ii.sale_price) - ii.cgst_amount - ii.sgst_amount - ii.igst_amount) AS taxable_value,
         SUM(ii.cgst_amount) AS cgst,
         SUM(ii.sgst_amount) AS sgst,
         SUM(ii.igst_amount) AS igst,
         SUM(ii.quantity * ii.sale_price) AS invoice_value
       FROM invoices i
       INNER JOIN invoice_items ii ON ii.invoice_no = i.invoice_no
       WHERE DATE(i.created_at) BETWEEN ? AND ?
         AND i.invoice_status <> 'CANCELLED'
         AND (i.transaction_type = 'B2B' OR COALESCE(i.customer_gstin, '') <> '')
       GROUP BY i.customer_gstin, customer_name, i.invoice_no, i.created_at, i.tax_type, ii.gst_percent
       ORDER BY i.created_at ASC, i.invoice_no ASC, ii.gst_percent ASC`,
      [from, to]
    );

    const [b2cl] = await db.query(
      `SELECT
         i.invoice_no,
         DATE_FORMAT(i.created_at, '%d-%m-%Y') AS invoice_date,
         COALESCE(i.customer_name, 'Consumer') AS customer_name,
         ii.gst_percent,
         SUM((ii.quantity * ii.sale_price) - ii.cgst_amount - ii.sgst_amount - ii.igst_amount) AS taxable_value,
         SUM(ii.igst_amount) AS igst,
         SUM(ii.quantity * ii.sale_price) AS invoice_value
       FROM invoices i
       INNER JOIN invoice_items ii ON ii.invoice_no = i.invoice_no
       WHERE DATE(i.created_at) BETWEEN ? AND ?
         AND i.invoice_status <> 'CANCELLED'
         AND i.transaction_type <> 'B2B'
         AND COALESCE(i.customer_gstin, '') = ''
         AND i.tax_type = 'INTERSTATE'
         AND i.grand_total > CASE WHEN DATE(i.created_at) >= '2024-08-01' THEN 100000 ELSE 250000 END
       GROUP BY i.invoice_no, i.created_at, customer_name, ii.gst_percent
       ORDER BY i.created_at ASC, i.invoice_no ASC, ii.gst_percent ASC`,
      [from, to]
    );

    const [b2c] = await db.query(
      `SELECT
         CASE WHEN i.tax_type = 'INTERSTATE' THEN 'B2CS-INTERSTATE' ELSE 'B2CS-LOCAL' END AS supply_type,
         ii.gst_percent,
         COUNT(DISTINCT i.invoice_no) AS bill_count,
         SUM((ii.quantity * ii.sale_price) - ii.cgst_amount - ii.sgst_amount - ii.igst_amount) AS taxable_value,
         SUM(ii.cgst_amount) AS cgst,
         SUM(ii.sgst_amount) AS sgst,
         SUM(ii.igst_amount) AS igst,
         SUM(ii.quantity * ii.sale_price) AS gross_value
       FROM invoices i
       INNER JOIN invoice_items ii ON ii.invoice_no = i.invoice_no
       WHERE DATE(i.created_at) BETWEEN ? AND ?
         AND i.invoice_status <> 'CANCELLED'
         AND i.transaction_type <> 'B2B'
         AND COALESCE(i.customer_gstin, '') = ''
         AND NOT (i.tax_type = 'INTERSTATE' AND i.grand_total > CASE WHEN DATE(i.created_at) >= '2024-08-01' THEN 100000 ELSE 250000 END)
       GROUP BY supply_type, ii.gst_percent
       ORDER BY supply_type ASC, ii.gst_percent ASC`,
      [from, to]
    );

    const [hsn] = await db.query(
      `SELECT
         COALESCE(NULLIF(ii.hsn_code, ''), NULLIF(p.hsn_code, ''), '') AS hsn_code,
         COALESCE(p.unit_type, '') AS unit_type,
         ii.gst_percent,
         SUM(ii.quantity) AS quantity,
         SUM((ii.quantity * ii.sale_price) - ii.cgst_amount - ii.sgst_amount - ii.igst_amount) AS taxable_value,
         SUM(ii.cgst_amount) AS cgst,
         SUM(ii.sgst_amount) AS sgst,
         SUM(ii.igst_amount) AS igst,
         SUM(ii.quantity * ii.sale_price) AS total_value
       FROM invoice_items ii
       INNER JOIN invoices i ON i.invoice_no = ii.invoice_no
       LEFT JOIN products p ON p.barcode = ii.barcode
       WHERE DATE(i.created_at) BETWEEN ? AND ? AND i.invoice_status <> 'CANCELLED'
       GROUP BY COALESCE(NULLIF(ii.hsn_code, ''), NULLIF(p.hsn_code, ''), ''), COALESCE(p.unit_type, ''), ii.gst_percent
       ORDER BY hsn_code ASC, ii.gst_percent ASC`,
      [from, to]
    );

    const [hsnB2b] = await db.query(
      `SELECT
         COALESCE(NULLIF(ii.hsn_code, ''), NULLIF(p.hsn_code, ''), '') AS hsn_code,
         COALESCE(p.unit_type, '') AS unit_type,
         ii.gst_percent,
         SUM(ii.quantity) AS quantity,
         SUM((ii.quantity * ii.sale_price) - ii.cgst_amount - ii.sgst_amount - ii.igst_amount) AS taxable_value,
         SUM(ii.cgst_amount) AS cgst,
         SUM(ii.sgst_amount) AS sgst,
         SUM(ii.igst_amount) AS igst,
         SUM(ii.quantity * ii.sale_price) AS total_value
       FROM invoice_items ii
       INNER JOIN invoices i ON i.invoice_no = ii.invoice_no
       LEFT JOIN products p ON p.barcode = ii.barcode
       WHERE DATE(i.created_at) BETWEEN ? AND ?
         AND i.invoice_status <> 'CANCELLED'
         AND (i.transaction_type = 'B2B' OR COALESCE(i.customer_gstin, '') <> '')
       GROUP BY COALESCE(NULLIF(ii.hsn_code, ''), NULLIF(p.hsn_code, ''), ''), COALESCE(p.unit_type, ''), ii.gst_percent
       ORDER BY hsn_code ASC, ii.gst_percent ASC`,
      [from, to]
    );

    const [hsnB2c] = await db.query(
      `SELECT
         COALESCE(NULLIF(ii.hsn_code, ''), NULLIF(p.hsn_code, ''), '') AS hsn_code,
         COALESCE(p.unit_type, '') AS unit_type,
         ii.gst_percent,
         SUM(ii.quantity) AS quantity,
         SUM((ii.quantity * ii.sale_price) - ii.cgst_amount - ii.sgst_amount - ii.igst_amount) AS taxable_value,
         SUM(ii.cgst_amount) AS cgst,
         SUM(ii.sgst_amount) AS sgst,
         SUM(ii.igst_amount) AS igst,
         SUM(ii.quantity * ii.sale_price) AS total_value
       FROM invoice_items ii
       INNER JOIN invoices i ON i.invoice_no = ii.invoice_no
       LEFT JOIN products p ON p.barcode = ii.barcode
       WHERE DATE(i.created_at) BETWEEN ? AND ?
         AND i.invoice_status <> 'CANCELLED'
         AND i.transaction_type <> 'B2B'
         AND COALESCE(i.customer_gstin, '') = ''
       GROUP BY COALESCE(NULLIF(ii.hsn_code, ''), NULLIF(p.hsn_code, ''), ''), COALESCE(p.unit_type, ''), ii.gst_percent
       ORDER BY hsn_code ASC, ii.gst_percent ASC`,
      [from, to]
    );

    const [nilExempt] = await db.query(
      `SELECT
         CASE WHEN i.transaction_type = 'B2B' OR COALESCE(i.customer_gstin, '') <> '' THEN 'Registered' ELSE 'Unregistered' END AS supply_type,
         SUM(ii.quantity * ii.sale_price) AS nil_rated_value
       FROM invoices i
       INNER JOIN invoice_items ii ON ii.invoice_no = i.invoice_no
       WHERE DATE(i.created_at) BETWEEN ? AND ?
         AND i.invoice_status <> 'CANCELLED'
         AND ii.gst_percent = 0
       GROUP BY supply_type
       ORDER BY supply_type ASC`,
      [from, to]
    );

    const [documents] = await db.query(
      `SELECT
         COUNT(*) AS issued_count,
         SUM(CASE WHEN invoice_status = 'CANCELLED' THEN 1 ELSE 0 END) AS cancelled_count,
         MIN(invoice_no) AS from_invoice,
         MAX(invoice_no) AS to_invoice
       FROM invoices
       WHERE DATE(created_at) BETWEEN ? AND ?`,
      [from, to]
    );

    const totals = [...b2b, ...b2cl, ...b2c].reduce((acc, row) => ({
      taxable: acc.taxable + Number(row.taxable_value || 0),
      cgst: acc.cgst + Number(row.cgst || 0),
      sgst: acc.sgst + Number(row.sgst || 0),
      igst: acc.igst + Number(row.igst || 0),
      total: acc.total + Number(row.invoice_value || row.gross_value || 0)
    }), { taxable: 0, cgst: 0, sgst: 0, igst: 0, total: 0 });

    res.json({
      from,
      to,
      b2b,
      b2cl,
      b2c,
      hsn,
      hsnB2b,
      hsnB2c,
      nilExempt,
      documents: {
        ...documents[0],
        netIssued: Number(documents[0]?.issued_count || 0) - Number(documents[0]?.cancelled_count || 0)
      },
      totals
    });
  } catch (err) {
    console.error('GSTR-1 report failed:', err.message);
    res.status(500).json({ error: 'Unable to load GSTR-1 report.' });
  }
});

router.get('/gstr2', authorize('SERVER', 'ADMIN'), async (req, res) => {
  try {
    const from = normalizeDate(req.query.from, todayIso());
    const to = normalizeDate(req.query.to, from);

    const [b2b] = await db.query(
      `SELECT
         ie.supplier_gstin,
         DATE_FORMAT(MIN(ie.created_at), '%Y-%m-%d') AS booking_date,
         ie.supplier_name,
         ie.supplier_invoice_no,
         DATE_FORMAT(COALESCE(ie.supplier_invoice_date, ie.created_at), '%d-%m-%Y') AS invoice_date,
         ie.inward_no,
         ie.tax_type,
         ii.gst_percent,
         SUM(ii.taxable_amount) AS taxable_value,
         SUM(ii.cgst_amount) AS cgst,
         SUM(ii.sgst_amount) AS sgst,
         SUM(ii.igst_amount) AS igst,
         SUM(ii.total_amount) AS invoice_value
       FROM inward_entries ie
       INNER JOIN inward_items ii ON ii.inward_no = ie.inward_no
       WHERE DATE(ie.created_at) BETWEEN ? AND ?
       GROUP BY ie.supplier_gstin, ie.supplier_name, ie.supplier_invoice_no,
                COALESCE(ie.supplier_invoice_date, DATE(ie.created_at)), ie.inward_no, ie.tax_type, ii.gst_percent
       ORDER BY COALESCE(ie.supplier_invoice_date, DATE(ie.created_at)) ASC, ie.inward_no ASC, ii.gst_percent ASC`,
      [from, to]
    );

    const [hsn] = await db.query(
      `SELECT
         COALESCE(NULLIF(ii.hsn_code, ''), NULLIF(p.hsn_code, ''), '') AS hsn_code,
         ii.gst_percent,
         SUM(ii.quantity) AS quantity,
         SUM(ii.taxable_amount) AS taxable_value,
         SUM(ii.cgst_amount) AS cgst,
         SUM(ii.sgst_amount) AS sgst,
         SUM(ii.igst_amount) AS igst,
         SUM(ii.total_amount) AS total_value
       FROM inward_items ii
       INNER JOIN inward_entries ie ON ie.inward_no = ii.inward_no
       LEFT JOIN products p ON p.barcode = ii.barcode
       WHERE DATE(ie.created_at) BETWEEN ? AND ?
       GROUP BY COALESCE(NULLIF(ii.hsn_code, ''), NULLIF(p.hsn_code, ''), ''), ii.gst_percent
       ORDER BY hsn_code ASC, ii.gst_percent ASC`,
      [from, to]
    );

    const totals = b2b.reduce((acc, row) => ({
      taxable: acc.taxable + Number(row.taxable_value || 0),
      cgst: acc.cgst + Number(row.cgst || 0),
      sgst: acc.sgst + Number(row.sgst || 0),
      igst: acc.igst + Number(row.igst || 0),
      total: acc.total + Number(row.invoice_value || 0)
    }), { taxable: 0, cgst: 0, sgst: 0, igst: 0, total: 0 });

    res.json({ from, to, b2b, hsn, totals });
  } catch (err) {
    console.error('GSTR-2 report failed:', err.message);
    res.status(500).json({ error: 'Unable to load GSTR-2 report.' });
  }
});

router.get('/gstr3', authorize('SERVER', 'ADMIN'), async (req, res) => {
  try {
    const from = normalizeDate(req.query.from, todayIso());
    const to = normalizeDate(req.query.to, from);

    const [outward] = await db.query(
      `SELECT
         ii.gst_percent,
         SUM((ii.sale_price * ii.quantity) - ii.cgst_amount - ii.sgst_amount - ii.igst_amount) AS taxable,
         SUM(ii.cgst_amount) AS cgst,
         SUM(ii.sgst_amount) AS sgst,
         SUM(ii.igst_amount) AS igst,
         SUM(ii.cgst_amount + ii.sgst_amount + ii.igst_amount) AS tax,
         SUM(ii.sale_price * ii.quantity) AS total
       FROM invoice_items ii
       INNER JOIN invoices i ON i.invoice_no = ii.invoice_no
       WHERE DATE(i.created_at) BETWEEN ? AND ? AND i.invoice_status <> 'CANCELLED'
       GROUP BY ii.gst_percent
       ORDER BY ii.gst_percent ASC`,
      [from, to]
    );

    const [inward] = await db.query(
      `SELECT
         ii.gst_percent,
         SUM(ii.taxable_amount) AS taxable,
         SUM(ii.cgst_amount) AS cgst,
         SUM(ii.sgst_amount) AS sgst,
         SUM(ii.igst_amount) AS igst,
         SUM(ii.gst_amount) AS tax,
         SUM(ii.total_amount) AS total
       FROM inward_items ii
       INNER JOIN inward_entries ie ON ie.inward_no = ii.inward_no
       WHERE DATE(ie.created_at) BETWEEN ? AND ?
       GROUP BY ii.gst_percent
       ORDER BY ii.gst_percent ASC`,
      [from, to]
    );

    const [threeBOutward] = await db.query(
      `SELECT
         CASE
           WHEN ii.gst_percent = 0 THEN '3.1(c) Nil rated / exempted outward supplies'
           ELSE '3.1(a) Outward taxable supplies'
         END AS section,
         SUM((ii.sale_price * ii.quantity) - ii.cgst_amount - ii.sgst_amount - ii.igst_amount) AS taxable,
         SUM(ii.igst_amount) AS igst,
         SUM(ii.cgst_amount) AS cgst,
         SUM(ii.sgst_amount) AS sgst,
         0 AS cess
       FROM invoice_items ii
       INNER JOIN invoices i ON i.invoice_no = ii.invoice_no
       WHERE DATE(i.created_at) BETWEEN ? AND ? AND i.invoice_status <> 'CANCELLED'
       GROUP BY section
       ORDER BY section ASC`,
      [from, to]
    );

    const [itcSummary] = await db.query(
      `SELECT
         '4(A)(5) All other ITC' AS section,
         SUM(ii.igst_amount) AS igst,
         SUM(ii.cgst_amount) AS cgst,
         SUM(ii.sgst_amount) AS sgst,
         0 AS cess
       FROM inward_items ii
       INNER JOIN inward_entries ie ON ie.inward_no = ii.inward_no
       WHERE DATE(ie.created_at) BETWEEN ? AND ?`,
      [from, to]
    );

    const [missingSalesHsn] = await db.query(
      `SELECT i.invoice_no, ii.barcode, ii.product_name, ii.gst_percent, ii.quantity
       FROM invoice_items ii
       INNER JOIN invoices i ON i.invoice_no = ii.invoice_no
       WHERE DATE(i.created_at) BETWEEN ? AND ?
         AND i.invoice_status <> 'CANCELLED'
         AND COALESCE(ii.hsn_code, '') = ''
       ORDER BY i.created_at ASC, i.invoice_no ASC
       LIMIT 200`,
      [from, to]
    );

    const [missingPurchaseHsn] = await db.query(
      `SELECT ie.inward_no, ii.barcode, ii.product_name, ii.gst_percent, ii.quantity
       FROM inward_items ii
       INNER JOIN inward_entries ie ON ie.inward_no = ii.inward_no
       WHERE DATE(ie.created_at) BETWEEN ? AND ?
         AND COALESCE(ii.hsn_code, '') = ''
       ORDER BY ie.created_at ASC, ie.inward_no ASC
       LIMIT 200`,
      [from, to]
    );

    const [missingB2bGstin] = await db.query(
      `SELECT invoice_no, COALESCE(customer_company_name, customer_name, 'Customer') AS party_name, grand_total, created_at
       FROM invoices
       WHERE DATE(created_at) BETWEEN ? AND ?
         AND invoice_status <> 'CANCELLED'
         AND transaction_type = 'B2B'
         AND COALESCE(customer_gstin, '') = ''
       ORDER BY created_at ASC
       LIMIT 200`,
      [from, to]
    );

    const [missingSupplierGstin] = await db.query(
      `SELECT inward_no, supplier_name, supplier_invoice_no, grand_total, created_at
       FROM inward_entries
       WHERE DATE(created_at) BETWEEN ? AND ?
         AND COALESCE(supplier_gstin, '') = ''
       ORDER BY created_at ASC
       LIMIT 200`,
      [from, to]
    );

    const [salesMismatch] = await db.query(
      `SELECT i.invoice_no, i.sub_total, i.gst_total, i.grand_total,
              SUM((ii.sale_price * ii.quantity) - ii.cgst_amount - ii.sgst_amount - ii.igst_amount) AS item_taxable,
              SUM(ii.cgst_amount + ii.sgst_amount + ii.igst_amount) AS item_gst,
              SUM(ii.sale_price * ii.quantity) AS item_total
       FROM invoices i
       INNER JOIN invoice_items ii ON ii.invoice_no = i.invoice_no
       WHERE DATE(i.created_at) BETWEEN ? AND ? AND i.invoice_status <> 'CANCELLED'
       GROUP BY i.invoice_no, i.sub_total, i.gst_total, i.grand_total
       HAVING ABS(i.sub_total - item_taxable) > 1 OR ABS(i.gst_total - item_gst) > 1 OR ABS(i.grand_total - item_total) > 1
       ORDER BY i.invoice_no ASC
       LIMIT 200`,
      [from, to]
    );

    const [purchaseMismatch] = await db.query(
      `SELECT ie.inward_no, ie.taxable_total, ie.gst_total, ie.grand_total,
              SUM(ii.taxable_amount) AS item_taxable,
              SUM(ii.gst_amount) AS item_gst,
              SUM(ii.total_amount) AS item_total
       FROM inward_entries ie
       INNER JOIN inward_items ii ON ii.inward_no = ie.inward_no
       WHERE DATE(ie.created_at) BETWEEN ? AND ?
       GROUP BY ie.inward_no, ie.taxable_total, ie.gst_total, ie.grand_total
       HAVING ABS(ie.taxable_total - item_taxable) > 1 OR ABS(ie.gst_total - item_gst) > 1 OR ABS(ie.grand_total - item_total) > 1
       ORDER BY ie.inward_no ASC
       LIMIT 200`,
      [from, to]
    );

    const outputTax = outward.reduce((sum, row) => sum + Number(row.tax || 0), 0);
    const inputTax = inward.reduce((sum, row) => sum + Number(row.tax || 0), 0);
    const itc = itcSummary[0] || {};
    const totals = {
      outwardTaxable: outward.reduce((sum, row) => sum + Number(row.taxable || 0), 0),
      outwardTax: outputTax,
      inwardTaxable: inward.reduce((sum, row) => sum + Number(row.taxable || 0), 0),
      inputTax,
      payable: outputTax - inputTax
    };

    res.json({
      from,
      to,
      outward,
      inward,
      threeB: {
        outward: threeBOutward,
        itc: [{
          section: itc.section || '4(A)(5) All other ITC',
          igst: Number(itc.igst || 0),
          cgst: Number(itc.cgst || 0),
          sgst: Number(itc.sgst || 0),
          cess: Number(itc.cess || 0)
        }],
        payment: [{
          description: 'Output tax minus input tax credit',
          outputTax,
          inputTax,
          payable: outputTax - inputTax
        }]
      },
      checks: {
        missingSalesHsn,
        missingPurchaseHsn,
        missingB2bGstin,
        missingSupplierGstin,
        salesMismatch,
        purchaseMismatch
      },
      totals
    });
  } catch (err) {
    console.error('GSTR-3 report failed:', err.message);
    res.status(500).json({ error: 'Unable to load GSTR-3 report.' });
  }
});

router.get('/exceptions', authorize('SERVER', 'ADMIN'), async (req, res) => {
  try {
    const from = normalizeDate(req.query.from, todayIso());
    const to = normalizeDate(req.query.to, from);
    const search = String(req.query.search || '').trim();
    const like = `%${search}%`;
    const cancelledSearchSql = search ? 'AND (invoice_no LIKE ? OR customer_name LIKE ? OR customer_phone LIKE ? OR cancel_reason LIKE ?)' : '';
    const returnSearchSql = search ? 'AND (sr.return_no LIKE ? OR sr.invoice_no LIKE ? OR i.customer_name LIKE ? OR i.customer_phone LIKE ? OR sr.reason LIKE ?)' : '';
    const [cancelled] = await db.query(
      `SELECT invoice_no, customer_name, customer_phone, grand_total, cancel_reason, cancelled_by, cancelled_at
       FROM invoices
       WHERE DATE(created_at) BETWEEN ? AND ? AND invoice_status = 'CANCELLED'
       ${cancelledSearchSql}
       ORDER BY cancelled_at DESC`,
      search ? [from, to, like, like, like, like] : [from, to]
    );
    const [returns] = await db.query(
      `SELECT sr.return_no, sr.invoice_no, i.customer_name, i.customer_phone, sr.reason, sr.refund_mode, sr.refund_total, sr.created_by, sr.created_at
       FROM sales_returns sr
       LEFT JOIN invoices i ON i.invoice_no = sr.invoice_no
       WHERE DATE(sr.created_at) BETWEEN ? AND ?
       ${returnSearchSql}
       ORDER BY sr.created_at DESC`,
      search ? [from, to, like, like, like, like, like] : [from, to]
    );
    res.json({ from, to, search, cancelled, returns });
  } catch (err) {
    console.error('Exception report failed:', err.message);
    res.status(500).json({ error: 'Unable to load exception report.' });
  }
});

module.exports = router;
