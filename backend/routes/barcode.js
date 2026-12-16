const { randomUUID } = require('node:crypto');
const express = require('express');
const fs = require('fs/promises');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { authenticate, authorize } = require('../middleware/auth');
const db = require('../config/db');
const { logError } = require('../services/logger');

const router = express.Router();
const execFileAsync = promisify(execFile);

const APP_ROOT = path.resolve(__dirname, '..', '..');
const TEMPLATE_DIR = path.join(APP_ROOT, 'barcode', 'templates');
const OUTPUT_DIR = path.join(APP_ROOT, 'barcode', 'output');
const DEFAULT_TEMPLATE = 'tsc-244-1-33x25-single.prn';

const TEMPLATE_META = {
  'tsc-244-pro-50x50-two-up.prn': {
    size: '50 x 50 mm Two-Up',
    printer: 'TSC TTP-244 Pro',
    shares: ['\\\\localhost\\TSC TTP-244 Pro', '\\\\localhost\\TSC-244-Pro']
  },
  'tsc-244-1-33x25-single.prn': {
    size: '38 x 25 mm Two-Up',
    printer: 'TSC TE244',
    shares: ['\\\\localhost\\TSC TTP-244 Pro', '\\\\localhost\\TSC-244-2', '\\\\localhost\\TSC TE244']
  },
  'tsc-te244-40x40-two-up.prn': {
    size: '40 x 40 mm Two-Up',
    printer: 'TSC TE244',
    shares: ['\\\\localhost\\TSC TE244', '\\\\localhost\\TSC TTP-244 -1', '\\\\localhost\\TSC 244-1']
  },
  'tsc-244-2-jewellery-100x15-tail.prn': {
    size: '100 x 15 mm Jewellery Tail',
    printer: 'TSC 244-2',
    shares: ['\\\\localhost\\TSC 244-2']
  }
};

function normalizeTemplateMeta(rawValue) {
  let parsed = {};
  try {
    parsed = rawValue ? JSON.parse(rawValue) : {};
  } catch (err) {
    parsed = {};
  }

  return Object.entries(TEMPLATE_META).reduce((acc, [templateName, defaults]) => {
    const configured = parsed?.[templateName] || {};
    const shares = Array.isArray(configured.shares)
      ? configured.shares
      : String(configured.shares || configured.share || '')
        .split(/\r?\n|,/)
        .map((share) => share.trim())
        .filter(Boolean);

    acc[templateName] = {
      size: defaults.size,
      printer: String(configured.printer || defaults.printer || '').trim(),
      shares: [...new Set(shares.length ? shares : defaults.shares)].slice(0, 5)
    };
    return acc;
  }, {});
}

async function getTemplateMeta(templateName) {
  try {
    const [rows] = await db.query(
      `SELECT setting_value FROM app_settings WHERE setting_key = 'barcode_printer_templates' LIMIT 1`
    );
    const configuredMeta = normalizeTemplateMeta(rows[0]?.setting_value || '');
    return configuredMeta[templateName] || TEMPLATE_META[templateName] || { size: templateName, printer: '', shares: [] };
  } catch (err) {
    return TEMPLATE_META[templateName] || { size: templateName, printer: '', shares: [] };
  }
}

async function getRequestedPrinterMeta(templateName, requestedPrinterName) {
  const templateMeta = await getTemplateMeta(templateName);
  const requested = String(requestedPrinterName || '').trim().toLowerCase();
  if (!requested || requested === String(templateMeta.printer || '').trim().toLowerCase()) return templateMeta;

  try {
    const [rows] = await db.query(
      `SELECT setting_value FROM app_settings WHERE setting_key = 'barcode_printer_templates' LIMIT 1`
    );
    const configuredMeta = normalizeTemplateMeta(rows[0]?.setting_value || '');
    const requestedPrinterMeta = Object.values(configuredMeta).find((meta) => (
      String(meta.printer || '').trim().toLowerCase() === requested
    ));
    return requestedPrinterMeta
      ? { ...requestedPrinterMeta, size: templateMeta.size }
      : templateMeta;
  } catch (err) {
    return templateMeta;
  }
}

function cleanTemplateName(value) {
  const fileName = path.basename(String(value || DEFAULT_TEMPLATE));
  return fileName.endsWith('.prn') ? fileName : DEFAULT_TEMPLATE;
}

function tsplText(value, maxLength = 30) {
  return String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/"/g, "'")
    .trim()
    .slice(0, maxLength);
}

function moneyText(value) {
  const amount = Number(String(value ?? '').replace(/,/g, ''));
  if (!Number.isFinite(amount)) return tsplText(value, 12);
  return amount.toFixed(2);
}

function replaceFields(block, data) {
  const fields = {
    PRODUCT_NAME: tsplText(data.product_name, 28).toUpperCase(),
    PRODUCT_NAME_25: tsplText(data.product_name, 25).toUpperCase(),
    PRODUCT_NAME_20: tsplText(data.product_name, 20).toUpperCase(),
    PRODUCT_NAME_18: tsplText(data.product_name, 18).toUpperCase(),
    BARCODE: tsplText(data.barcode, 40),
    MRP: moneyText(data.mrp),
    SALE_PRICE: moneyText(data.sale_price),
    QTY: tsplText(data.qty, 10),
    UNIT: tsplText(data.unit, 10),
    PKD_DATE: tsplText(data.pkd_date, 14),
    // Keep older/custom sticker templates working if they use the former key.
    PACKED_DATE: tsplText(data.pkd_date, 14),
    COMPANY: tsplText(data.company, 32),
    COMPANY_22: tsplText(data.company, 22),
    COMPANY_20: tsplText(data.company, 20),
    ADDRESS_LINE_1: tsplText(data.address_line_1 || data.address, 38),
    ADDRESS_LINE_1_28: tsplText(data.address_line_1 || data.address, 28),
    ADDRESS_LINE_1_24: tsplText(data.address_line_1 || data.address, 24),
    ADDRESS_LINE_2: tsplText(data.address_line_2, 38),
    ADDRESS_LINE_2_24: tsplText(data.address_line_2, 24),
    CUSTOMER_CARE: tsplText(data.customer_care, 48),
    ADDRESS: tsplText(data.address, 40),
    PHONE: tsplText(data.phone, 20)
  };

  return Object.entries(fields).reduce((text, [key, value]) => (
    text.replaceAll(`{{${key}}}`, value)
  ), block);
}

function extractBlock(template, name) {
  const pattern = new RegExp(`{{#${name}}}([\\s\\S]*?){{/${name}}}`, 'g');
  const match = pattern.exec(template);
  return match ? match[1].trim() : '';
}

function renderLabels(template, data) {
  const labelBlock = extractBlock(template, 'LABEL');
  const requestedStickerCount = Math.max(Number.parseInt(data.stickerCount, 10) || 1, 1);
  const stickerCount = requestedStickerCount;

  if (labelBlock) {
    const renderedLabels = Array.from({ length: stickerCount }, () => replaceFields(labelBlock, data));
    return template
      .replace(/{{#LABEL}}[\s\S]*?{{\/LABEL}}/, renderedLabels.join('\r\n'))
      .replace(/\r?\n/g, '\r\n');
  }

  const rowBlock = extractBlock(template, 'ROW');
  const leftBlock = extractBlock(rowBlock, 'LEFT');
  const rightBlock = extractBlock(rowBlock, 'RIGHT');
  const renderedRows = [];

  const renderRow = (includeRight, copies = 1) => rowBlock
    .replace(/{{#LEFT}}[\s\S]*?{{\/LEFT}}/, replaceFields(leftBlock, data))
    .replace(/{{#RIGHT}}[\s\S]*?{{\/RIGHT}}/, includeRight ? replaceFields(rightBlock, data) : '')
    .replace(/PRINT\s+1\s*,\s*1/i, `PRINT 1,${copies}`);

  const completeRows = Math.floor(stickerCount / 2);
  if (completeRows > 0) renderedRows.push(renderRow(true, completeRows));
  if (stickerCount % 2 === 1) renderedRows.push(renderRow(false, 1));

  return template
    .replace(/{{#ROW}}[\s\S]*?{{\/ROW}}/, renderedRows.join('\r\n'))
    .replace(/\r?\n/g, '\r\n');
}

async function sendPrnToPrinter(outputPath, printerShares) {
  const shares = Array.isArray(printerShares) ? printerShares.filter(Boolean) : [printerShares].filter(Boolean);
  if (!shares.length) {
    throw new Error('Printer share is not configured for this sticker template.');
  }

  await fs.access(outputPath);
  const errors = [];

  for (const printerShare of shares) {
    try {
      if (!/^\\\\[^\\/"\x00-\x1f]+\\[^\\/"\x00-\x1f]+$/.test(printerShare)) {
        throw new Error('Expected a Windows printer share path.');
      }
      await execFileAsync('cmd.exe', ['/d', '/v:off', '/c', 'copy /b "%BADIZO_PRN_SOURCE%" "%BADIZO_PRN_SHARE%"'], {
        windowsVerbatimArguments: true,
        env: { ...process.env, BADIZO_PRN_SOURCE: outputPath, BADIZO_PRN_SHARE: printerShare },
        windowsHide: true,
        timeout: 15000
      });
      return printerShare;
    } catch (err) {
      const detail = String(err.stderr || err.stdout || err.message || '').trim();
      errors.push(`${printerShare}: ${detail || err.message}`);
    }
  }

  throw new Error(
    `Unable to send sticker file to barcode printer. Tried: ${shares.join(', ')}. Share the Windows printer with one of these exact names and try again. Details: ${errors.join(' | ')}`
  );
}

async function waitForBarcodeQueue(printerShare) {
  const [, , computer, share] = printerShare.split('\\');
  const script = `
$ErrorActionPreference = 'Stop'
$connection = @{}
if ($env:BADIZO_QUEUE_HOST -notin @('localhost', '127.0.0.1', $env:COMPUTERNAME)) {
  $connection.ComputerName = $env:BADIZO_QUEUE_HOST
}
$printer = Get-Printer @connection | Where-Object { $_.ShareName -eq $env:BADIZO_QUEUE_SHARE } | Select-Object -First 1
if (-not $printer) { throw 'Unable to locate the barcode printer queue.' }
$deadline = (Get-Date).AddSeconds(10)
Start-Sleep -Milliseconds 500
while ((Get-Date) -lt $deadline) {
  $jobs = @(Get-PrintJob @connection -PrinterName $printer.Name)
  if ($jobs.Count -eq 0) { exit 0 }
  Start-Sleep -Milliseconds 500
}
throw 'The barcode print queue has not finished. Check the printer before retrying.'
`;
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    env: { ...process.env, BADIZO_QUEUE_HOST: computer, BADIZO_QUEUE_SHARE: share },
    windowsHide: true,
    timeout: 11000
  });
}

router.use(authenticate);

router.get('/template', authorize('SERVER', 'ADMIN'), async (req, res) => {
  try {
    const templateName = cleanTemplateName(req.query.template);
    const templatePath = path.join(TEMPLATE_DIR, templateName);
    const template = await fs.readFile(templatePath, 'utf8');
    res.json({ template, template_name: templateName, template_path: templatePath });
  } catch (err) {
    console.error('Barcode template read failed:', err.message);
    logError('Barcode template read failed', err, { template: req.query?.template });
    res.status(500).json({ error: 'Unable to read barcode PRN template.' });
  }
});

router.get('/print-logs', authorize('SERVER', 'ADMIN'), async (req, res) => {
  const { from, to, search = '' } = req.query || {};
  const clauses = [];
  const params = [];

  if (from) {
    clauses.push('DATE(created_at) >= ?');
    params.push(from);
  }
  if (to) {
    clauses.push('DATE(created_at) <= ?');
    params.push(to);
  }
  if (String(search).trim()) {
    clauses.push('(barcode LIKE ? OR product_name LIKE ? OR template_name LIKE ? OR printer_name LIKE ?)');
    const value = `%${String(search).trim()}%`;
    params.push(value, value, value, value);
  }

  try {
    const [rows] = await db.query(
      `SELECT id, barcode, product_name, mrp, sale_price, pkd_date, qty, unit,
              template_name, sticker_size, printer_name, sticker_count, output_name,
              output_path, created_by, created_at
       FROM barcode_print_logs
       ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
       ORDER BY created_at DESC
       LIMIT 500`,
      params
    );
    const totals = rows.reduce((acc, row) => ({
      prints: acc.prints + 1,
      stickers: acc.stickers + Number(row.sticker_count || 0)
    }), { prints: 0, stickers: 0 });
    res.json({ rows, totals });
  } catch (err) {
    console.error('Barcode print log report failed:', err.message);
    logError('Barcode print log report failed', err, { query: req.query });
    res.status(500).json({ error: 'Unable to load barcode sticker print report.' });
  }
});

router.post('/preview', authorize('SERVER', 'ADMIN', 'COUNTER'), async (req, res) => {
  try {
    const templateName = cleanTemplateName(req.body?.template_name);
    const template = await fs.readFile(path.join(TEMPLATE_DIR, templateName), 'utf8');
    res.json({ prn: renderLabels(template, { ...req.body, stickerCount: 1 }) });
  } catch (err) {
    res.status(400).json({ error: 'Unable to preview the selected label template.' });
  }
});

router.post('/prn', authorize('SERVER', 'ADMIN', 'COUNTER'), async (req, res) => {
  let connection;
  try {
    const requestedStickerCount = req.body?.stickerCount ?? 1;
    const stickerCount = Number(requestedStickerCount);
    if (!Number.isInteger(stickerCount) || stickerCount < 1 || stickerCount > 1000000) {
      return res.status(400).json({ error: 'Sticker count must be a whole number between 1 and 10,00,000.' });
    }
    await fs.mkdir(OUTPUT_DIR, { recursive: true });
    const templateName = cleanTemplateName(req.body?.template_name);
    const templateMeta = await getRequestedPrinterMeta(templateName, req.body?.printer_name);
    const templatePath = path.join(TEMPLATE_DIR, templateName);
    const template = await fs.readFile(templatePath, 'utf8');
    const prn = renderLabels(template, req.body || {});
    const safeBarcode = tsplText(req.body?.barcode || 'barcode', 24).replace(/[^A-Z0-9_-]/gi, '_');
    const outputName = `${safeBarcode}_${Date.now()}_${randomUUID()}.prn`;
    const outputPath = path.join(OUTPUT_DIR, outputName);

    await fs.writeFile(outputPath, prn, 'utf8');
    const barcode = String(req.body?.barcode || '').trim().toUpperCase();

    connection = await db.getConnection();
    await connection.beginTransaction();
    const [productRows] = await connection.query(
      `SELECT barcode, product_name, stock_qty FROM products WHERE barcode = ? LIMIT 1 FOR UPDATE`,
      [barcode]
    );
    if (!productRows.length) {
      const error = new Error('Product not found for this barcode. Stock and sticker report were not updated.');
      error.statusCode = 404;
      throw error;
    }

    const product = productRows[0];
    const oldStockQty = Number(product.stock_qty || 0);
    const newStockQty = oldStockQty + stickerCount;

    const [printLogResult] = await connection.query(
      `INSERT INTO barcode_print_logs
       (barcode, product_name, mrp, sale_price, pkd_date, qty, unit, template_name,
        sticker_size, printer_name, sticker_count, output_name, output_path, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        tsplText(req.body?.barcode, 120),
        tsplText(req.body?.product_name, 255).toUpperCase(),
        Number(req.body?.mrp || 0) || 0,
        Number(req.body?.sale_price || 0) || 0,
        tsplText(req.body?.pkd_date, 20),
        tsplText(req.body?.qty, 20),
        tsplText(req.body?.unit, 20),
        templateName,
        templateMeta.size,
        templateMeta.printer,
        stickerCount,
        outputName,
        outputPath,
        req.user?.username || ''
      ]
    );

    await connection.query(
      `UPDATE products SET stock_qty = ?, updated_at = CURRENT_TIMESTAMP WHERE barcode = ?`,
      [newStockQty, barcode]
    );
    await connection.query(
      `INSERT INTO stock_adjustments
       (barcode, product_name, old_qty, adjustment_qty, new_qty, reason, note, created_by)
       VALUES (?, ?, ?, ?, ?, 'OTHER', ?, ?)`,
      [
        barcode,
        product.product_name,
        oldStockQty,
        stickerCount,
        newStockQty,
        `Barcode stickers printed (print log #${printLogResult.insertId})`,
        req.user?.username || ''
      ]
    );
    await connection.commit();

    res.json({
      prn,
      template_name: templateName,
      template_path: templatePath,
      output_name: outputName,
      output_path: outputPath,
      sticker_count: stickerCount,
      old_stock_qty: oldStockQty,
      new_stock_qty: newStockQty,
      sticker_size: templateMeta.size,
      printer_name: templateMeta.printer
    });
  } catch (err) {
    if (connection) {
      try { await connection.rollback(); } catch (_rollbackError) {}
    }
    console.error('Barcode PRN render failed:', err.message);
    logError('Barcode PRN render failed', err, {
      barcode: req.body?.barcode,
      product_name: req.body?.product_name,
      template_name: req.body?.template_name,
      stickerCount: req.body?.stickerCount,
      user: req.user?.username || ''
    });
    res.status(err.statusCode || 500).json({ error: err.statusCode ? err.message : 'Unable to generate barcode PRN.' });
  } finally {
    if (connection) connection.release();
  }
});

// Browsers use the configured server printer; desktop clients can print locally.
router.post('/print', authorize('SERVER', 'ADMIN', 'COUNTER'), async (req, res) => {
  try {
    const templateName = cleanTemplateName(req.body?.template_name);
    const templateMeta = await getRequestedPrinterMeta(templateName, req.body?.printer_name);
    const outputName = path.basename(String(req.body?.output_name || ''));

    if (!/^[A-Z0-9_-]+\.prn$/i.test(outputName)) {
      return res.status(400).json({ error: 'Valid PRN output file name is required.' });
    }

    const outputPath = path.join(OUTPUT_DIR, outputName);
    const printerShare = await sendPrnToPrinter(outputPath, templateMeta.shares);
    let queueCompleted = false;
    try {
      await waitForBarcodeQueue(printerShare);
      queueCompleted = true;
    } catch (err) {
      logError('Unable to verify barcode queue completion', err, { printerShare, outputName });
    }

    res.json({
      printed: true,
      queue_completed: queueCompleted,
      output_name: outputName,
      output_path: outputPath,
      printer_name: templateMeta.printer,
      printer_share: printerShare
    });
  } catch (err) {
    console.error('Barcode PRN print failed:', err.message);
    logError('Barcode PRN print failed', err, {
      output_name: req.body?.output_name,
      template_name: req.body?.template_name,
      user: req.user?.username || ''
    });
    res.status(500).json({ error: err.message || 'Unable to print barcode sticker.' });
  }
});

module.exports = router;
