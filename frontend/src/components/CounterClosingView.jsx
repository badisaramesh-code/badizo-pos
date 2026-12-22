import React, { useEffect, useMemo, useRef, useState } from 'react';
import ClosingAccountInput from './ClosingAccountInput';
import * as XLSX from 'xlsx';
import {
  fetchCounterHandover,
  fetchCounterHandoverHistory,
  fetchSettings,
  getStoredUser,
  saveCounterHandover
} from '../api/client';
import { formatDisplayDate, normalizeDateInput, todayIso } from '../utils/date';
import { formatMoney, toNumber } from '../utils/money';

const DEFAULT_DENOMINATIONS = [500, 200, 100, 50, 20, 10, 5, 2, 1];
const HANDOVER_TRANSACTION_ROWS = 30;
const REQUIRED_ENTRY_DETAILS = [
  'UPI SALE', 'NUMBER'
];
const HANDOVER_PRINT_MANUAL_ROWS = 23;
const HANDOVER_PRINT_DENOMINATION_ROWS = 8;
const AUTO_ENTRY_DETAILS = new Set(['Counter Closing Cash', 'Today Sale']);
const COUNTER_CLOSING_VIEW_REQUEST_KEY = 'badizo_counter_closing_view_request';
const COUNTER_CLOSING_LAST_SELECTION_KEY = 'badizo_counter_closing_last_selection';
const EMPTY_SNAPSHOT = {
  counter_sales: 0,
  wholesale_sales: 0,
  all_counter_sales: 0,
  cash_sales: 0,
  upi_sales: 0,
  card_sales: 0,
  other_sales: 0,
  exchange_bill_count: 0,
  exchange_sale_total: 0,
  exchange_less: 0,
  exchange_net_total: 0,
  all_exchange_bill_count: 0,
  all_exchange_sale_total: 0,
  all_exchange_less: 0,
  all_exchange_net_total: 0
};

function emptyDenominations(denominations) {
  return denominations.reduce((acc, value) => ({ ...acc, [value]: '' }), {});
}

function blankEntry(direction = 'CR') {
  return { entry_type: 'GENERAL', details: '', remarks: '', direction, amount: '' };
}

function isAutoEntry(entry) {
  return AUTO_ENTRY_DETAILS.has(String(entry.details || '').trim());
}

function isEntryFilled(entry) {
  return Boolean(String(entry.details || '').trim() || String(entry.remarks || '').trim() || normalizeAmount(entry.amount) > 0);
}

function normalizeEntryCount(rows) {
  const sourceRows = Array.isArray(rows) ? rows : [];
  const remaining = sourceRows.map((entry) => ({
    ...blankEntry(entry.direction === 'DR' ? 'DR' : 'CR'),
    ...entry,
    details: entry.details || '',
    remarks: entry.remarks || '',
    amount: entry.amount === undefined || entry.amount === null ? '' : String(entry.amount)
  }));
  const normalized = REQUIRED_ENTRY_DETAILS.map((details) => {
    const index = remaining.findIndex((entry) => String(entry.details).trim().toUpperCase() === details);
    return index >= 0
      ? { ...remaining.splice(index, 1)[0], details }
      : { ...blankEntry(), details };
  });
  normalized.push(...remaining.filter(isEntryFilled));

  while (normalized.length < HANDOVER_TRANSACTION_ROWS) {
    normalized.push(blankEntry());
  }

  return normalized;
}

function normalizeAmount(value) {
  const amount = Number(value || 0);
  return Number.isFinite(amount) ? amount : 0;
}

function formatAmountInput(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  return normalizeAmount(text).toFixed(2);
}

function getOrderedRange(fromDate, toDate) {
  return fromDate <= toDate ? { from: fromDate, to: toDate } : { from: toDate, to: fromDate };
}

function exportWorkbook(filename, sheets) {
  const workbook = XLSX.utils.book_new();
  sheets.forEach(({ name, rows }) => {
    const worksheet = XLSX.utils.json_to_sheet(rows.length ? rows : [{ Message: 'No data available' }]);
    XLSX.utils.book_append_sheet(workbook, worksheet, name.slice(0, 31));
  });
  XLSX.writeFile(workbook, filename);
}

function makeDefaultEntries() {
  return normalizeEntryCount([]);
}

function readLastCounterClosingSelection(fallbackCounterNo) {
  try {
    const stored = JSON.parse(window.sessionStorage.getItem(COUNTER_CLOSING_LAST_SELECTION_KEY) || 'null');
    return {
      date: normalizeDateInput(stored?.date || todayIso()),
      counterNo: Math.max(Number.parseInt(stored?.counterNo, 10) || fallbackCounterNo, 1)
    };
  } catch (_err) {
    return { date: todayIso(), counterNo: fallbackCounterNo };
  }
}

function counterDisplayLabel(currentUser, counterNo) {
  if (currentUser?.role === 'COUNTER' && currentUser?.system_no) {
    return `S${currentUser.system_no}/Counter${counterNo}`;
  }
  return `Counter ${counterNo}`;
}

function normalizeSnapshot(source) {
  const counterSales = toNumber(source?.counter_sales);
  const cashSales = toNumber(source?.cash_sales);
  const upiSales = toNumber(source?.upi_sales);
  const cardSales = toNumber(source?.card_sales);
  const explicitOther = source?.other_sales === undefined || source?.other_sales === null
    ? counterSales - cashSales - upiSales - cardSales
    : toNumber(source.other_sales);

  return {
    counter_sales: counterSales,
    wholesale_sales: toNumber(source?.wholesale_sales),
    all_counter_sales: toNumber(source?.all_counter_sales),
    cash_sales: cashSales,
    upi_sales: upiSales,
    card_sales: cardSales,
    other_sales: Math.max(explicitOther, 0),
    exchange_bill_count: Number(source?.exchange_bill_count || 0),
    exchange_sale_total: toNumber(source?.exchange_sale_total),
    exchange_less: toNumber(source?.exchange_less),
    exchange_net_total: toNumber(source?.exchange_net_total),
    all_exchange_bill_count: Number(source?.all_exchange_bill_count || 0),
    all_exchange_sale_total: toNumber(source?.all_exchange_sale_total),
    all_exchange_less: toNumber(source?.all_exchange_less),
    all_exchange_net_total: toNumber(source?.all_exchange_net_total)
  };
}

function moneyWords(amount) {
  const value = Math.round(Number(amount || 0));
  if (!value) return 'Zero Rupees Only';
  return `${new Intl.NumberFormat('en-IN').format(value)} Rupees Only`;
}

function formatDateTime(value) {
  if (!value) return '-';
  const parsed = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(parsed.getTime())) return String(value);
  return parsed.toLocaleString('en-IN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true
  });
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export default function CounterClosingView({ onClose }) {
  const currentUser = getStoredUser();
  const canViewSales = ['ADMIN', 'SERVER'].includes(currentUser?.role);
  const isCounterUser = currentUser?.role === 'COUNTER';
  const userCounterNo = currentUser?.counter_no || 1;
  const [initialSelection] = useState(() => readLastCounterClosingSelection(userCounterNo));

  const [date, setDate] = useState(initialSelection.date);
  const [historyFrom, setHistoryFrom] = useState(initialSelection.date);
  const [historyTo, setHistoryTo] = useState(initialSelection.date);
  const [counterNo, setCounterNo] = useState(isCounterUser ? userCounterNo : initialSelection.counterNo);
  const currentCounterLabel = counterDisplayLabel(currentUser, counterNo);
  const [counterCount, setCounterCount] = useState(6);
  const [shopName, setShopName] = useState('Hyper Fresh Mart LLP');
  const [sheetNo, setSheetNo] = useState('');
  const [sheetMeta, setSheetMeta] = useState({ created_at: '', updated_at: '' });
  const [snapshot, setSnapshot] = useState(EMPTY_SNAPSHOT);
  const [denominationList, setDenominationList] = useState(DEFAULT_DENOMINATIONS);
  const [denominations, setDenominations] = useState(emptyDenominations(DEFAULT_DENOMINATIONS));
  const [openingCash, setOpeningCash] = useState('');
  const [entries, setEntries] = useState(makeDefaultEntries);
  const [searchVendors, setSearchVendors] = useState(false);
  const [activeEntryIndex, setActiveEntryIndex] = useState(0);
  const [isExistingSheet, setIsExistingSheet] = useState(false);
  const [handedOverBy, setHandedOverBy] = useState('');
  const [takenOverBy, setTakenOverBy] = useState('');
  const [notes, setNotes] = useState('');
  const [history, setHistory] = useState({ rows: [] });
  const [statusMessage, setStatusMessage] = useState('');
  const [errorMessage, setErrorMessage] = useState('');
  const [isHandoverLoading, setIsHandoverLoading] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const handedOverByRef = useRef(null);
  const takenOverByRef = useRef(null);
  const entryDetailRefs = useRef([]);
  const denominationInputRefs = useRef([]);
  const historySectionRef = useRef(null);

  useEffect(() => {
    function focusNotesDenomination(event) {
      if (!event.ctrlKey || !event.altKey || event.shiftKey || event.metaKey || event.repeat) return;
      if (!['Control', 'Alt'].includes(event.key) || event.getModifierState?.('AltGraph')) return;
      const input = denominationInputRefs.current[0];
      if (!input) return;
      event.preventDefault();
      input.scrollIntoView({ block: 'center', behavior: 'smooth' });
      input.focus({ preventScroll: true });
      input.select();
    }
    window.addEventListener('keydown', focusNotesDenomination);
    return () => window.removeEventListener('keydown', focusNotesDenomination);
  }, []);

  useEffect(() => {
    loadSettings();
  }, []);

  useEffect(() => {
    const rawRequest = window.sessionStorage.getItem(COUNTER_CLOSING_VIEW_REQUEST_KEY);
    if (!rawRequest) return;
    window.sessionStorage.removeItem(COUNTER_CLOSING_VIEW_REQUEST_KEY);
    try {
      const request = JSON.parse(rawRequest);
      const requestedDate = normalizeDateInput(request.date);
      const requestedCounter = Math.max(Number.parseInt(request.counterNo, 10) || userCounterNo, 1);
      setDate(requestedDate);
      setCounterNo(requestedCounter);
      setStatusMessage(`Opening saved counter closing sheet for ${formatDisplayDate(requestedDate)} Counter ${requestedCounter}.`);
    } catch (err) {
      setErrorMessage('Unable to open selected counter closing sheet.');
    }
  }, [userCounterNo]);

  useEffect(() => {
    loadHandover();
    if (!isCounterUser) loadHistory();
  }, [date, counterNo]);

  useEffect(() => {
    window.sessionStorage.setItem(COUNTER_CLOSING_LAST_SELECTION_KEY, JSON.stringify({ date, counterNo }));
  }, [date, counterNo]);

  const denominationRows = useMemo(() => {
    return denominationList.map((value) => {
      const qty = Math.max(Number(denominations[value]) || 0, 0);
      return { value, qty, amount: value * qty };
    });
  }, [denominationList, denominations]);

  const notesTotal = useMemo(() => {
    return denominationRows.reduce((sum, row) => sum + row.amount, 0);
  }, [denominationRows]);

  const enteredEntries = useMemo(() => (
    entries.filter((entry) => isEntryFilled(entry) && !isAutoEntry(entry))
  ), [entries]);

  const displayEntryRows = useMemo(() => (
    entries.map((entry, index) => ({ entry, index }))
  ), [entries]);

  const entryTotals = useMemo(() => {
    return enteredEntries.reduce((acc, entry) => {
      const amount = normalizeAmount(entry.amount);
      if (entry.direction === 'DR') acc.dr += amount;
      else acc.cr += amount;
      return acc;
    }, { dr: 0, cr: 0 });
  }, [enteredEntries]);

  const autoClosingCash = toNumber(openingCash);
  const autoTodaySale = toNumber(snapshot.counter_sales);
  const autoLedgerRows = useMemo(() => ([
    { entry_type: 'CLOSING_BASE', details: 'Counter Closing Cash', remarks: 'Auto from opening cash', direction: 'CR', amount: autoClosingCash ? String(autoClosingCash) : '' },
    { entry_type: 'SALES', details: 'Today Sale', remarks: 'Auto counter sales total', direction: 'CR', amount: autoTodaySale ? String(autoTodaySale) : '' }
  ]), [autoClosingCash, autoTodaySale]);
  const drTotal = entryTotals.dr + notesTotal;
  const crTotal = entryTotals.cr + autoClosingCash + autoTodaySale;
  const varianceAmount = drTotal - crTotal;
  const cashBalance = notesTotal;
  const printableEntries = enteredEntries;
  const printableDenominationRows = useMemo(() => (
    denominationRows.filter((row) => row.qty > 0)
  ), [denominationRows]);
  const handoverPrintEntryRows = useMemo(() => {
    const rows = [
      {
        details: 'Counter open Cash',
        remarks: '',
        direction: 'DR',
        amount: autoClosingCash
      },
      ...printableEntries.map((entry) => ({
        details: entry.details,
        remarks: entry.remarks,
        direction: entry.direction,
        amount: normalizeAmount(entry.amount)
      }))
    ].slice(0, HANDOVER_PRINT_MANUAL_ROWS);

    while (rows.length < HANDOVER_PRINT_MANUAL_ROWS) {
      rows.push({ details: '', remarks: '', direction: '', amount: 0 });
    }

    return rows;
  }, [autoClosingCash, printableEntries]);
  const handoverPrintDenominationRows = useMemo(() => {
    const rows = printableDenominationRows.slice(0, HANDOVER_PRINT_DENOMINATION_ROWS);
    while (rows.length < HANDOVER_PRINT_DENOMINATION_ROWS) {
      rows.push({ value: '', qty: '', amount: 0 });
    }
    return rows;
  }, [printableDenominationRows]);
  const handoverPrintDrTotal = entryTotals.dr + autoClosingCash + notesTotal;
  const handoverPrintCrTotal = entryTotals.cr + autoClosingCash + autoTodaySale;
  const handoverPrintDifference = handoverPrintDrTotal - handoverPrintCrTotal;
  const handoverPrintDifferenceDr = handoverPrintDifference > 0.01 ? handoverPrintDifference : 0;
  const handoverPrintDifferenceCr = handoverPrintDifference < -0.01 ? Math.abs(handoverPrintDifference) : 0;
  const handoverPrintTallyTotal = Math.max(handoverPrintDrTotal, handoverPrintCrTotal);

  async function loadSettings() {
    try {
      const settings = await fetchSettings();
      const count = Math.max(Number.parseInt(settings.counter_count, 10) || 1, 1);
      setCounterCount(count);
      setShopName(settings.shop_name || 'Hyper Fresh Mart LLP');
      if (!isCounterUser && counterNo > count) setCounterNo(1);
    } catch (err) {
      setCounterCount(6);
    }
  }

  async function loadHandover(options = {}) {
    const { manual = false } = options;
    const saleDate = normalizeDateInput(date);
    if (saleDate !== date) setDate(saleDate);
    setStatusMessage('');
    setErrorMessage('');
    setIsHandoverLoading(true);
    try {
      const result = await fetchCounterHandover(saleDate, counterNo);
      const nextSnapshot = normalizeSnapshot(result.snapshot);
      const nextDenominations = (result.denominations || DEFAULT_DENOMINATIONS).filter((value) => Number(value) !== 2000);
      const savedSheet = result.sheet;
      setSheetNo(savedSheet?.sheet_no || result.sheet_no || '');
      setSheetMeta(savedSheet ? { created_at: savedSheet.created_at || '', updated_at: savedSheet.updated_at || '' } : { created_at: '', updated_at: '' });
      setSnapshot(nextSnapshot);
      setDenominationList(nextDenominations);

      if (savedSheet) {
        setOpeningCash(String(toNumber(savedSheet.opening_cash)));
        setEntries(normalizeEntryCount((savedSheet.entries || []).filter((entry) => !isAutoEntry(entry))));
        setActiveEntryIndex(0);
        setIsExistingSheet(true);
        setDenominations({
          ...emptyDenominations(nextDenominations),
          ...(savedSheet.denominations || []).filter((row) => nextDenominations.includes(Number(row.denomination_value))).reduce((acc, row) => ({ ...acc, [Number(row.denomination_value)]: String(toNumber(row.quantity)) }), {})
        });
        setHandedOverBy(savedSheet.handed_over_by || '');
        setTakenOverBy(savedSheet.taken_over_by || '');
        setNotes(savedSheet.notes || '');
        setStatusMessage('Existing handover sheet loaded for this counter and date.');
      } else {
        setOpeningCash('');
        setEntries(makeDefaultEntries());
        setActiveEntryIndex(0);
        setIsExistingSheet(false);
        setDenominations(emptyDenominations(nextDenominations));
        setHandedOverBy('');
        setTakenOverBy('');
        setNotes('');
        if (manual && !canViewSales) {
          setStatusMessage('Day sheet loaded.');
        } else if (manual && !(nextSnapshot.counter_sales > 0)) {
          if (nextSnapshot.all_counter_sales > 0) {
            setStatusMessage(`No bills found for ${currentCounterLabel} on ${formatDisplayDate(saleDate)}. All counters have sales for this date.`);
          } else {
            const latestBillDate = nextSnapshot.latest_invoice_date
              ? ` Latest bill date in this database is ${formatDisplayDate(nextSnapshot.latest_invoice_date)}.`
              : '';
            setStatusMessage(`No bills found for selected sale date ${formatDisplayDate(saleDate)}.${latestBillDate}`);
          }
        }
      }
    } catch (err) {
      setErrorMessage(err.response?.data?.error || 'Unable to load counter handover sheet.');
    } finally {
      setIsHandoverLoading(false);
    }
  }

  async function loadHistory() {
    const range = getOrderedRange(normalizeDateInput(historyFrom), normalizeDateInput(historyTo));
    try {
      setHistory(await fetchCounterHandoverHistory({ ...range, counterNo: counterNo || '' }));
    } catch (err) {
      setHistory({ rows: [] });
    }
  }

  async function viewSavedSheet(row) {
    setDate(normalizeDateInput(row.closing_date));
    setCounterNo(Number(row.counter_no));
    setStatusMessage(`Viewing sheet ${row.sheet_no}.`);
    window.setTimeout(() => {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }, 0);
  }

  async function showOldSheets() {
    await loadHistory();
    window.setTimeout(() => {
      historySectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 0);
  }

  function updateEntry(index, field, value, kind) {
    if (field === 'details' && index < REQUIRED_ENTRY_DETAILS.length) return;
    setActiveEntryIndex(index);
    if (isExistingSheet) setIsExistingSheet(false);
    setEntries((current) => current.map((entry, rowIndex) => (
      rowIndex === index ? { ...entry, ...(field === 'details' ? { entry_type: kind ? `CLOSING_${kind}` : 'GENERAL' } : {}), [field]: value } : entry
    )));
  }

  function updateOpeningCash(value) {
    setOpeningCash(value);
  }

  function formatOpeningCash() {
    setOpeningCash((current) => formatAmountInput(current));
  }

  function formatEntryAmount(index) {
    setEntries((current) => current.map((entry, rowIndex) => (
      rowIndex === index ? { ...entry, amount: formatAmountInput(entry.amount) } : entry
    )));
  }

  function focusEntryDetails(index) {
    setActiveEntryIndex(index);
    window.setTimeout(() => {
      entryDetailRefs.current[index]?.focus();
      entryDetailRefs.current[index]?.select?.();
    }, 0);
  }

  function moveToNextEntryOnEnter(event, index) {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    formatEntryAmount(index);
    focusEntryDetails(Math.min(index + 1, entries.length - 1));
  }

  function moveBetweenDenominations(event, index) {
    if (!['Enter', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    const direction = ['Enter', 'ArrowRight', 'ArrowDown'].includes(event.key) ? 1 : -1;
    const nextIndex = Math.min(Math.max(index + direction, 0), denominationRows.length - 1);
    denominationInputRefs.current[nextIndex]?.focus();
    denominationInputRefs.current[nextIndex]?.select?.();
  }

  function resetAccountingRows() {
    setEntries(makeDefaultEntries());
    setActiveEntryIndex(0);
    setIsExistingSheet(false);
  }

  function clearEntry(index) {
    setEntries((current) => current.map((entry, rowIndex) => (
      rowIndex === index ? { ...blankEntry(), details: REQUIRED_ENTRY_DETAILS[index] || '' } : entry
    )));
    setActiveEntryIndex(index);
    setIsExistingSheet(false);
    focusEntryDetails(index);
  }

  function startCashEntry(direction, details) {
    const nextDetails = details || (direction === 'DR' ? 'Cash Outgoing' : 'Cash Incoming');
    const emptyIndex = entries.findIndex((entry) => !isEntryFilled(entry));
    const targetIndex = emptyIndex >= 0 ? emptyIndex : entries.length;

    setEntries((current) => (targetIndex === current.length ? [...current, blankEntry()] : current).map((entry, rowIndex) => (
      rowIndex === targetIndex
        ? { ...entry, details: entry.details || nextDetails, direction, amount: entry.amount || '' }
        : entry
    )));
    setActiveEntryIndex(targetIndex);
    setIsExistingSheet(false);
    focusEntryDetails(targetIndex);
  }

  async function handleSave() {
    setStatusMessage('');
    setErrorMessage('');

    const fallbackPerson = currentUser?.username || `Counter ${counterNo}`;
    const saveHandedOverBy = handedOverBy.trim() || fallbackPerson;
    const saveTakenOverBy = takenOverBy.trim() || fallbackPerson;
    if (!handedOverBy.trim()) setHandedOverBy(saveHandedOverBy);
    if (!takenOverBy.trim()) setTakenOverBy(saveTakenOverBy);

    setIsSaving(true);
    setStatusMessage('Saving handover sheet and posting ledger...');
    try {
      const result = await saveCounterHandover({
        date: normalizeDateInput(date),
        counter_no: counterNo,
        opening_cash: openingCash,
        entries: [...enteredEntries, ...autoLedgerRows].map((entry, index) => ({ ...entry, line_no: index + 1 })),
        denominations,
        handed_over_by: saveHandedOverBy,
        taken_over_by: saveTakenOverBy,
        notes
      });
      await loadHandover();
      if (!isCounterUser) await loadHistory();
      setSheetNo(result.sheet_no || sheetNo);
      setSheetMeta({ created_at: result.created_at || '', updated_at: result.updated_at || '' });
      setStatusMessage(`Sheet ${result.sheet_no} saved. Ledger rows posted: ${Number(result.ledger_entry_count || 0)}. Cash notes balance: ${formatMoney(result.cash_balance)}.${canViewSales ? ` Difference: ${formatMoney(result.variance_amount)}.` : ''}`);
    } catch (err) {
      const message = err.code === 'ECONNABORTED'
        ? 'Save timed out while posting ledger. Please press View to check if the sheet saved, then try again if needed.'
        : err.response?.data?.error || 'Unable to save counter handover sheet.';
      setErrorMessage(message);
      setStatusMessage('Save failed. Sheet was not confirmed.');
    } finally {
      setIsSaving(false);
    }
  }

  function exportHandoverExcel() {
    const saleDate = normalizeDateInput(date);
    exportWorkbook(`badizo_counter_handover_${saleDate}_C${counterNo}.xlsx`, [
      {
        name: 'Handover Sheet',
        rows: printableEntries.map((entry, index) => ({
          Sno: index + 1,
          Details: entry.details,
          Remarks: entry.remarks,
          DR: entry.direction === 'DR' ? normalizeAmount(entry.amount) : '',
          CR: entry.direction === 'CR' ? normalizeAmount(entry.amount) : ''
        })).concat([
          { Sno: '', Details: 'Cash Notes Denomination Total', Remarks: '', DR: notesTotal, CR: '' },
          { Sno: '', Details: 'Counter Closing Cash', Remarks: 'Auto from opening cash', DR: '', CR: autoClosingCash },
          ...(canViewSales ? [{ Sno: '', Details: 'Today Sale', Remarks: 'Auto counter sales total', DR: '', CR: autoTodaySale },
          { Sno: '', Details: 'Counter Closing Total', Remarks: '', DR: drTotal, CR: crTotal }] : [])
        ])
      },
      {
        name: 'Denominations',
        rows: printableDenominationRows.map((row) => ({ Denomination: row.value, Quantity: row.qty, Amount: row.amount }))
      }
    ]);
  }

  function exportHistoryExcel() {
    const range = getOrderedRange(normalizeDateInput(historyFrom), normalizeDateInput(historyTo));
    exportWorkbook(`badizo_counter_handover_history_${range.from}_to_${range.to}.xlsx`, [
      {
        name: 'Handover History',
        rows: (history.rows || []).map((row) => ({
          Date: formatDisplayDate(row.closing_date),
          Counter: row.counter_no,
          Sheet: row.sheet_no,
          'Counter Sale': Number(row.counter_sales || 0),
          'All Counter Sale': Number(row.all_counter_sales || 0),
          DR: Number(row.dr_total || 0),
          CR: Number(row.cr_total || 0),
          'Cash Notes Balance': Number(row.cash_balance || 0),
          Difference: Number(row.variance_amount || 0),
          Handover: row.handed_over_by,
          Checked: row.taken_over_by,
          'Added At': formatDateTime(row.created_at),
          'Edited At': formatDateTime(row.updated_at)
        }))
      }
    ]);
  }

  function buildHandoverPrintHtml(mode) {
    const normalizedMode = mode === 'A4' ? 'A4' : 'Thermal';
    const printClass = normalizedMode === 'A4' ? 'printing-a4' : 'printing-thermal';
    if (normalizedMode === 'Thermal') {
      const entryRows = handoverPrintEntryRows.map((entry, index) => `
        <tr>
          <td>${index + 1}</td>
          <td class="handover-details-cell">${escapeHtml(entry.details)}</td>
          <td>${escapeHtml(entry.remarks)}</td>
          <td>${entry.direction === 'DR' && normalizeAmount(entry.amount) ? normalizeAmount(entry.amount).toFixed(2) : ''}</td>
          <td>${entry.direction === 'CR' && normalizeAmount(entry.amount) ? normalizeAmount(entry.amount).toFixed(2) : ''}</td>
        </tr>
      `).join('');
      const denominationRowsMarkup = handoverPrintDenominationRows.map((row, index) => `
        <tr>
          <td>${25 + index}</td>
          <td></td>
          <td>${row.value ? `${Number(row.value).toFixed(0)} x ${escapeHtml(row.qty || 0)}` : ''}</td>
          <td>${row.amount ? row.amount.toFixed(2) : ''}</td>
          <td></td>
        </tr>
      `).join('');

      return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Counter Closing Thermal</title>
  <style>
    @page { size: 80mm auto; margin: 0; }
    html, body {
      width: 80mm;
      margin: 0;
      padding: 0;
      background: #fff;
      color: #111;
      font-family: Arial, Helvetica, sans-serif;
    }
    .counter-sale-slip {
      display: block;
      width: 72mm;
      margin: 0;
      position: relative;
      padding: 2mm 4mm 2mm 2mm;
      background: #fff;
      color: #111;
      font-size: 9px;
      line-height: 1.15;
    }
    .thermal-brand-edge {
      position: absolute;
      top: 0.4mm;
      left: 10mm;
      font-size: 8px;
      line-height: 1;
      font-weight: 800;
      letter-spacing: 0;
      color: #111;
    }
    h1 {
      margin: 0;
      padding: 2px;
      border: 1px solid #111;
      border-bottom: 0;
      font-size: 12px;
      line-height: 1.2;
      text-align: center;
      text-transform: lowercase;
    }
    .meta, .sale-row {
      display: grid;
      border: 1px solid #111;
      border-bottom: 0;
    }
    .meta { grid-template-columns: 1fr 1.7fr 0.7fr; }
    .sale-row { grid-template-columns: 1fr 1fr; }
    .meta > *, .sale-row > * {
      padding: 2px;
      border-right: 1px solid #111;
      text-align: center;
      font-size: 9px;
    }
    .meta > *:last-child, .sale-row > *:last-child { border-right: 0; }
    table {
      width: 100%;
      border-collapse: collapse;
      table-layout: fixed;
    }
    th, td {
      border: 1px solid #111;
      padding: 1px 2px;
      height: 13px;
      font-size: 8px;
      vertical-align: middle;
      word-break: break-word;
    }
    th:nth-child(1), td:nth-child(1) { width: 5mm; text-align: center; }
    th:nth-child(2), td:nth-child(2) { width: 22mm; }
    th:nth-child(3), td:nth-child(3) { width: 15mm; }
    th:nth-child(4), th:nth-child(5), td:nth-child(4), td:nth-child(5) { width: 10mm; text-align: right; }
    tfoot th { font-weight: 700; }
    .handover-details-cell { font-weight: 400; }
    .handover-negative-difference {
      color: #d00000 !important;
      font-weight: 900 !important;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    .balance {
      padding: 5px 2px;
      text-align: center;
      font-size: 9px;
      line-height: 1.25;
    }
    .signatures {
      display: grid;
      grid-template-columns: 1fr 1fr 1fr;
      gap: 3px;
      margin-top: 8mm;
      font-size: 8px;
      text-align: center;
    }
  </style>
</head>
<body>
  <div class="counter-sale-slip">
    <div class="thermal-brand-edge">Badizo</div>
    <h1>${escapeHtml(shopName)}</h1>
    <div class="meta">
      <span>Date : ${escapeHtml(formatDisplayDate(date))}</span>
      <strong>Counter Handover Daily Sheet</strong>
      <span>Counter : ${escapeHtml(currentCounterLabel)}</span>
    </div>
    ${canViewSales ? `<div class="sale-row">
      <strong>${escapeHtml(currentCounterLabel)} sale Rs. ${normalizeAmount(snapshot.counter_sales).toFixed(2)}</strong>
      <strong>All Counters sale Rs : ${normalizeAmount(snapshot.all_counter_sales).toFixed(2)}</strong>
    </div>
    <div class="sale-row">
      <strong>Exchange Bills ${Number(snapshot.exchange_bill_count || 0)} / Rs. ${normalizeAmount(snapshot.exchange_less).toFixed(2)}</strong>
      <strong>All Exchange ${Number(snapshot.all_exchange_bill_count || 0)} / Rs. ${normalizeAmount(snapshot.all_exchange_less).toFixed(2)}</strong>
    </div>
    <div class="sale-row">
      <strong>Exchange Sale Rs. ${normalizeAmount(snapshot.exchange_sale_total).toFixed(2)} Net Rs. ${normalizeAmount(snapshot.exchange_net_total).toFixed(2)}</strong>
      <strong>All Ex Sale Rs. ${normalizeAmount(snapshot.all_exchange_sale_total).toFixed(2)} Net Rs. ${normalizeAmount(snapshot.all_exchange_net_total).toFixed(2)}</strong>
    </div>
    ` : ''}
    <table>
      <thead><tr><th>Sno</th><th>Details</th><th>Remarks</th><th>DR Rs</th><th>CR Rs</th></tr></thead>
      <tbody>
        ${entryRows}
        <tr><td>24</td><td colspan="4"><strong>Notes Dinomination</strong></td></tr>
        ${denominationRowsMarkup}
        <tr><td>33</td><td>Counter Closing Cash</td><td></td><td></td><td>${autoClosingCash ? autoClosingCash.toFixed(2) : ''}</td></tr>
        ${canViewSales ? `<tr><td>34</td><td>To Day Sale</td><td></td><td></td><td>${autoTodaySale ? autoTodaySale.toFixed(2) : ''}</td></tr>
        <tr><td>35</td><td>Difference +/-</td><td></td><td>${handoverPrintDifferenceDr ? handoverPrintDifferenceDr.toFixed(2) : ''}</td><td class="${handoverPrintDifferenceCr ? 'handover-negative-difference' : ''}">${handoverPrintDifferenceCr ? handoverPrintDifferenceCr.toFixed(2) : ''}</td></tr>
      ` : ''}
      </tbody>
      ${canViewSales ? `<tfoot><tr><th>36</th><th>Counter closing Total</th><th></th><th>${handoverPrintTallyTotal.toFixed(2)}</th><th>${handoverPrintTallyTotal.toFixed(2)}</th></tr></tfoot>` : ''}
    </table>
    <div class="balance">
      <strong>To Day Cash Notes Count Onwords Balance Rs. ${cashBalance.toFixed(2)}</strong><br />
      <span>${escapeHtml(moneyWords(cashBalance))}</span>
    </div>
    <div class="signatures">
      <span>Taken Over By<br /><strong>${escapeHtml(takenOverBy || '-')}</strong></span>
      <span>Checked Signature</span>
      <span>Handed Over By<br /><strong>${escapeHtml(handedOverBy || '-')}</strong></span>
    </div>
  </div>
</body>
</html>`;
    }

    const sourceSheetMarkup = document.querySelector('.handover-print-sheet')?.outerHTML || '';
    const sheetMarkup = sourceSheetMarkup;
    const appStyleMarkup = Array.from(document.querySelectorAll('style, link[rel="stylesheet"]'))
      .map((node) => node.outerHTML)
      .join('\n');
    const a4StyleMarkup = `<style>
      @page { size: A4 portrait; margin: 6mm; }
      html, body { margin: 0; padding: 0; background: #fff; color: #111; }
      body { width: 198mm; font-family: Arial, Helvetica, sans-serif; }
      .print-area, .handover-print-area { display: block; width: 198mm; height: 285mm; margin: 0; padding: 0; overflow: hidden; background: #fff; break-inside: avoid; page-break-inside: avoid; }
      .handover-print-sheet { box-sizing: border-box; position: relative; width: 192mm; height: 283mm; margin: 0 auto; padding: 3mm; overflow: hidden; color: #111; background: #fff; font-family: Arial, Helvetica, sans-serif; font-size: 10px; break-inside: avoid; page-break-inside: avoid; }
      .thermal-brand-edge { font-size: 8px; font-weight: 800; }
      .handover-print-sheet h1 { margin: 0; border: 1px solid #111; border-bottom: 0; text-align: center; font-size: 15px; line-height: 1.25; text-transform: lowercase; }
      .handover-print-meta, .handover-print-sale-row { display: grid; border: 1px solid #111; border-bottom: 0; }
      .handover-print-meta { grid-template-columns: 1fr 2.2fr .8fr; }
      .handover-print-sale-row { grid-template-columns: 1fr 1fr; }
      .handover-print-meta > *, .handover-print-sale-row > * { padding: 2px 4px; border-right: 1px solid #111; text-align: center; }
      .handover-print-meta > *:last-child, .handover-print-sale-row > *:last-child { border-right: 0; }
      .handover-print-sheet table { width: 100%; border-collapse: collapse; }
      .handover-print-sheet th, .handover-print-sheet td { height: 15px; padding: 1px 3px; border: 1px solid #111; vertical-align: middle; line-height: 1.1; }
      .handover-print-sheet tbody td:not(:first-child),
      .handover-print-sheet tfoot th:not(:first-child) { font-size: 11px; font-weight: 700; }
      .handover-print-sheet .handover-negative-difference { color: #d00000; font-weight: 900; }
      .handover-print-sheet th:nth-child(1), .handover-print-sheet td:nth-child(1) { width: 11mm; text-align: center; }
      .handover-print-sheet th:nth-child(4), .handover-print-sheet th:nth-child(5), .handover-print-sheet td:nth-child(4), .handover-print-sheet td:nth-child(5) { width: 25mm; text-align: right; }
      .handover-print-balance { display: flex; flex-direction: column; gap: 3px; padding: 5px; text-align: center; font-size: 11px; }
      .handover-print-balance strong { font-size: 12px; }
      .handover-signatures { display: grid; grid-template-columns: 1fr 1fr 1fr; margin-top: 10mm; font-size: 11px; }
      @media print { html, body, .print-area, .handover-print-area, .handover-print-sheet { display: block !important; visibility: visible !important; } .handover-print-area *, .handover-print-sheet * { visibility: visible !important; } }
    </style>`;
    const styleMarkup = normalizedMode === 'A4' ? a4StyleMarkup : appStyleMarkup;    const thermalCss = normalizedMode === 'Thermal' ? `
      body.printing-handover.printing-thermal,
      body.printing-handover.printing-thermal #root,
      body.printing-handover.printing-thermal .handover-print-area {
        width: 80mm !important;
        min-width: 80mm !important;
        max-width: 80mm !important;
        margin: 0 !important;
        padding: 0 !important;
        overflow: visible !important;
        background: #fff !important;
      }
      body.printing-handover.printing-thermal .handover-print-sheet {
        width: 80mm !important;
        min-width: 80mm !important;
        max-width: 80mm !important;
        min-height: 0 !important;
        max-height: none !important;
        position: relative !important;
        padding: 2mm !important;
        overflow: visible !important;
        font-size: 10px !important;
        line-height: 1.2 !important;
      }
      body.printing-handover.printing-thermal .thermal-brand-edge {
        position: absolute !important;
        top: 0.4mm !important;
        left: 10mm !important;
        font-size: 8px !important;
        line-height: 1 !important;
        font-weight: 800 !important;
        letter-spacing: 0 !important;
        color: #111 !important;
      }
      body.printing-handover.printing-thermal .handover-print-sheet h1 {
        font-size: 13px !important;
        line-height: 1.25 !important;
      }
      body.printing-handover.printing-thermal .handover-print-meta,
      body.printing-handover.printing-thermal .handover-print-sale-row {
        display: block !important;
      }
      body.printing-handover.printing-thermal .handover-print-meta > *,
      body.printing-handover.printing-thermal .handover-print-sale-row > * {
        display: block !important;
        padding: 2px 3px !important;
        border-right: 0 !important;
        border-bottom: 1px solid #111 !important;
        text-align: left !important;
      }
      body.printing-handover.printing-thermal .handover-print-sheet th,
      body.printing-handover.printing-thermal .handover-print-sheet td {
        height: auto !important;
        padding: 2px !important;
        font-size: 9px !important;
        word-break: break-word;
      }
      body.printing-handover.printing-thermal .handover-print-sheet th:nth-child(1),
      body.printing-handover.printing-thermal .handover-print-sheet td:nth-child(1) {
        width: 7mm !important;
      }
      body.printing-handover.printing-thermal .handover-print-sheet th:nth-child(4),
      body.printing-handover.printing-thermal .handover-print-sheet th:nth-child(5),
      body.printing-handover.printing-thermal .handover-print-sheet td:nth-child(4),
      body.printing-handover.printing-thermal .handover-print-sheet td:nth-child(5) {
        width: 13mm !important;
      }
      body.printing-handover.printing-thermal .handover-print-balance {
        gap: 3px !important;
        padding: 6px 2px !important;
        font-size: 11px !important;
      }
      body.printing-handover.printing-thermal .handover-signatures {
        margin-top: 8mm !important;
        gap: 3px !important;
        font-size: 9px !important;
      }
    ` : '';

    return `<!doctype html>
<html class="printing-handover ${printClass}">
<head>
  <meta charset="utf-8" />
  <title>Counter Closing Print</title>
  <base href="${window.location.origin}/" />
  ${styleMarkup}
  <style>
    html, body { margin: 0 !important; padding: 0 !important; background: #fff !important; }
    .handover-print-area { display: block !important; visibility: visible !important; }
    .handover-print-area * { visibility: visible !important; }
    ${thermalCss}
  </style>
</head>
<body class="printing-handover ${printClass}">
  <div class="print-area handover-print-area ${normalizedMode === 'A4' ? 'print-a4' : 'print-thermal'}">${sheetMarkup}</div>
</body>
</html>`;
  }

  async function printHandoverSheet(mode) {
    const normalizedMode = mode === 'A4' ? 'A4' : 'Thermal';
    const isPrintCancelled = (err) => /cancel/i.test(String(err?.message || err || ''));
    if (window.badizoDesktop?.printThermalHtml && normalizedMode === 'Thermal') {
      try {
        await window.badizoDesktop.printThermalHtml({
          html: buildHandoverPrintHtml('Thermal'),
          widthMm: 80,
          feedMarginMm: 4
        });
        setStatusMessage('Counter closing sheet sent to thermal printer.');
        return;
      } catch (err) {
        if (isPrintCancelled(err)) {
          setStatusMessage('Counter closing thermal print cancelled.');
          return;
        }
        setErrorMessage(err.message || 'Unable to print counter closing sheet on thermal printer.');
        return;
      }
    }

    if (window.badizoDesktop?.printHtml && normalizedMode === 'A4') {
      try {
        await window.badizoDesktop.printHtml({
          html: buildHandoverPrintHtml('A4'),
          mode: 'A4',
          silent: false
        });
        setStatusMessage('Counter closing sheet sent to A4 printer.');
        return;
      } catch (err) {
        if (isPrintCancelled(err)) {
          setStatusMessage('Counter closing A4 print cancelled.');
          return;
        }
        setErrorMessage(err.message || 'Unable to print counter closing sheet on A4 printer.');
        return;
      }
    }

    if (normalizedMode === 'A4') {
      const a4PrintWindow = window.open('', '_blank', 'popup=yes,width=1100,height=800');
      if (!a4PrintWindow) {
        setErrorMessage('Counter Closing A4 print window was blocked. Allow pop-ups and try again.');
        return;
      }
      a4PrintWindow.document.open();
      a4PrintWindow.document.write(buildHandoverPrintHtml('A4'));
      a4PrintWindow.document.close();
      const finishA4Print = () => {
        try {
          if (!a4PrintWindow.closed) a4PrintWindow.close();
        } catch (_err) {
          // The browser owns the temporary print window after the dialog opens.
        }
      };
      a4PrintWindow.addEventListener('afterprint', finishA4Print, { once: true });
      window.setTimeout(() => {
        a4PrintWindow.focus();
        a4PrintWindow.print();
      }, 300);
      return;
    }
    const printClass = normalizedMode === 'A4' ? 'printing-a4' : 'printing-thermal';
    document.documentElement.classList.add('printing-handover', printClass);
    document.body.classList.add('printing-handover', printClass);
    window.setTimeout(() => {
      window.print();
      window.setTimeout(() => {
        document.body.classList.remove('printing-handover', printClass);
        document.documentElement.classList.remove('printing-handover', printClass);
      }, 500);
    }, 50);
  }

  const counterOptions = Array.from({ length: counterCount }, (_, index) => index + 1);

  const saveButton = <button className="primary-button handover-save-button" type="button" onClick={handleSave} disabled={isSaving}>{isSaving ? 'Saving...' : 'Save'}</button>;

  return (
    <div className="form-stack counter-handover-view">
      <div className="form-stack handover-entry-pane" role="region" aria-label="Counter closing entries" tabIndex={0}>
      {errorMessage && <div className="alert-box">{errorMessage}</div>}
      {statusMessage && <div className="change-box">{statusMessage}</div>}

      <section className="panel counter-handover-card">
        <div className="panel-header green">
          <h2 className="panel-title">Counter Handover Daily Sheet</h2>
          <div className="report-filter-row closing-filter-row">
            <button className="secondary-button" type="button" onClick={() => printHandoverSheet('Thermal')}>Thermal Print</button>
            <button className="secondary-button" type="button" onClick={() => printHandoverSheet('A4')}>A4 Print</button>
            <button className="secondary-button" type="button" onClick={exportHandoverExcel}>Export Excel</button>
            {!isCounterUser && <button className="secondary-button" type="button" onClick={showOldSheets}>Old Sheets</button>}
            <label className="date-range-field">
              <span className="field-label">Date</span>
              <input className="field report-date-input" type="date" value={normalizeDateInput(date)} onChange={(event) => setDate(normalizeDateInput(event.target.value))} />
            </label>
            <label>
              <span className="field-label">Counter</span>
              <select className="select" value={counterNo} disabled={isCounterUser} onChange={(event) => setCounterNo(Number(event.target.value))}>
                {counterOptions.map((value) => <option key={value} value={value}>Counter {value}</option>)}
              </select>
            </label>
            <button className="secondary-button" type="button" onClick={() => loadHandover({ manual: true })} disabled={isHandoverLoading}>{isHandoverLoading ? 'Viewing...' : 'View'}</button>
          </div>
        </div>

        <div className="panel-body form-stack">
          <div className="handover-heading">
            <strong>{shopName}</strong>
            <span className="handover-heading-title">Accounting DR / CR Transactions</span>
            <span className="handover-heading-chip">Sale Date: {formatDisplayDate(date)}</span>
            <span className="handover-heading-chip">Sheet: {sheetNo || '-'}</span>
            <span className="handover-heading-chip">Counter: {currentCounterLabel}</span>
            <span className="handover-heading-chip">Added: {formatDateTime(sheetMeta.created_at)}</span>
            <span className="handover-heading-chip">Edited: {formatDateTime(sheetMeta.updated_at)}</span>
          </div>

          {canViewSales && <div className="handover-sales-strip">
            <div><span>Total Sale</span><strong>{formatMoney(snapshot.counter_sales)}</strong></div>
            <div><span>Cash Sale</span><strong>{formatMoney(snapshot.cash_sales)}</strong></div>
            <div><span>UPI Sale</span><strong>{formatMoney(snapshot.upi_sales)}</strong></div>
            <div><span>Card Sale</span><strong>{formatMoney(snapshot.card_sales)}</strong></div>
            <div><span>Other Sale</span><strong>{formatMoney(snapshot.other_sales)}</strong></div>
            <div><span>Exchange Bills</span><strong>{Number(snapshot.exchange_bill_count || 0)}</strong></div>
            <div><span>Exchange Sale</span><strong>{formatMoney(snapshot.exchange_sale_total)}</strong></div>
            <div><span>Exchange Less</span><strong>{formatMoney(snapshot.exchange_less)}</strong></div>
            <div><span>Exchange Net</span><strong>{formatMoney(snapshot.exchange_net_total)}</strong></div>
            <div><span>All Counters Sale</span><strong>{formatMoney(snapshot.all_counter_sales)}</strong></div>
            <div><span>All Exchange Bills</span><strong>{Number(snapshot.all_exchange_bill_count || 0)}</strong></div>
            <div><span>All Exchange Sale</span><strong>{formatMoney(snapshot.all_exchange_sale_total)}</strong></div>
            <div><span>All Exchange Less</span><strong>{formatMoney(snapshot.all_exchange_less)}</strong></div>
            <div><span>All Exchange Net</span><strong>{formatMoney(snapshot.all_exchange_net_total)}</strong></div>
            <div><span>Wholesale Sale</span><strong>{formatMoney(snapshot.wholesale_sales)}</strong></div>
          </div>}

          <div className="handover-actions-row">
            <label>
              <span className="field-label">Opening Cash</span>
              <input className="field amount-field no-spinner" inputMode="decimal" value={openingCash} onChange={(event) => updateOpeningCash(event.target.value)} onBlur={formatOpeningCash} />
            </label>
            <label>
              <span className="field-label">Handed Over By</span>
              <input ref={handedOverByRef} className="field" value={handedOverBy} onChange={(event) => setHandedOverBy(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); takenOverByRef.current?.focus(); takenOverByRef.current?.select?.(); } }} />
            </label>
            <label>
              <span className="field-label">Checked / Taken By</span>
              <input ref={takenOverByRef} className="field" value={takenOverBy} onChange={(event) => setTakenOverBy(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); focusEntryDetails(0); } }} />
            </label>
            <button className="secondary-button" type="button" onClick={() => startCashEntry('CR')}>Cash In</button>
            <button className="secondary-button" type="button" onClick={() => startCashEntry('DR')}>Cash Out</button>
            <button className="secondary-button" type="button" onClick={() => startCashEntry('DR', 'Charges')}>Charges</button>
            <button className="secondary-button" type="button" onClick={resetAccountingRows}>Reset Rows From Sales</button>
          </div>

          <section className="panel">
            <p style={{margin:'0 0 8px',fontSize:12}}>Details: type 3 letters to select an existing Named Ledger (GEN → GENERAL, ADV → ADVANCE).</p>
            <label><input type="checkbox" checked={searchVendors} onChange={event => setSearchVendors(event.target.checked)} /> Search Local / Non-Local vendors</label>
            <div className="panel-body table-scroll handover-entry-table-scroll">
              <table className="history-table handover-table">
                <thead><tr><th>Sno</th><th>Details</th><th>Remarks</th><th>DR Rs</th><th>CR Rs</th><th>Clear</th></tr></thead>
                <tbody>
                  {displayEntryRows.length === 0 && isExistingSheet ? (
                    <tr><td colSpan="6">No manual entries saved for this sheet.</td></tr>
                  ) : displayEntryRows.map(({ entry, index }) => (
                    <tr key={index}>
                      <td>{index + 1}</td>
                      <td>
                        {index >= REQUIRED_ENTRY_DETAILS.length ? (
                          <ClosingAccountInput index={index} value={entry.details} vendors={searchVendors}
                            inputRef={element => { entryDetailRefs.current[index] = element; }}
                            onFocus={() => setActiveEntryIndex(index)}
                            onChange={(value, kind) => updateEntry(index, 'details', value, kind)} />
                        ) : <input
                          ref={(element) => { entryDetailRefs.current[index] = element; }}
                          className="field handover-details-input"
                          value={entry.details}
                          readOnly={index < REQUIRED_ENTRY_DETAILS.length}
                          onFocus={() => setActiveEntryIndex(index)}
                          onChange={(event) => updateEntry(index, 'details', event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') {
                              event.preventDefault();
                              const remarksInput = event.currentTarget.closest('tr')?.querySelector('.handover-remarks-input');
                              remarksInput?.focus();
                            }
                          }}
                          placeholder="Type details..."
                        />}
                        {['CLOSING_CUSTOMER', 'CLOSING_LOCAL', 'CLOSING_NON_LOCAL'].includes(entry.entry_type) && (
                          <small style={{ display: 'block' }}>
                            {entry.entry_type === 'CLOSING_CUSTOMER' ? 'Customer' : entry.entry_type === 'CLOSING_LOCAL' ? 'Local vendor' : 'Non-Local vendor'}
                            {entry.entry_type === 'CLOSING_CUSTOMER' ? ' · DR: Unpaid sale · CR: Payment or advance received' : ' · CR: We owe them · DR: We paid them'}
                          </small>
                        )}
                      </td>
                      <td>
                        <input
                          className="field handover-remarks-input"
                          value={entry.remarks}
                          onFocus={() => setActiveEntryIndex(index)}
                          onChange={(event) => updateEntry(index, 'remarks', event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') {
                              event.preventDefault();
                              const drInput = event.currentTarget.closest('tr')?.querySelector('.handover-dr-input');
                              drInput?.focus();
                            }
                          }}
                          placeholder="Remarks"
                        />
                      </td>
                      <td>
                        <input
                          className="field amount-field handover-dr-input"
                          inputMode="decimal"
                          value={entry.direction === 'DR' ? entry.amount : ''}
                          onChange={(event) => updateEntry(index, 'amount', event.target.value)}
                          onBlur={() => formatEntryAmount(index)}
                          onFocus={() => {
                            setActiveEntryIndex(index);
                            updateEntry(index, 'direction', 'DR');
                          }}
                          onKeyDown={(event) => moveToNextEntryOnEnter(event, index)}
                        />
                      </td>
                      <td>
                        <input
                          className="field amount-field"
                          inputMode="decimal"
                          value={entry.direction === 'CR' ? entry.amount : ''}
                          onChange={(event) => updateEntry(index, 'amount', event.target.value)}
                          onBlur={() => formatEntryAmount(index)}
                          onFocus={() => {
                            setActiveEntryIndex(index);
                            updateEntry(index, 'direction', 'CR');
                          }}
                          onKeyDown={(event) => moveToNextEntryOnEnter(event, index)}
                        />
                      </td>
                      <td>
                        <button
                          className="handover-row-clear-button"
                          type="button"
                          onClick={() => clearEntry(index)}
                        >
                          Clear
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className="panel">
            <div className="panel-header handover-denomination-header">
              <h3 className="panel-title">Notes Denomination <small>(Ctrl + Alt)</small></h3>
              <strong>Today Cash Notes Count Balance: {formatMoney(cashBalance)}</strong>
            </div>
            <div className="panel-body handover-denomination-grid">
              {denominationRows.map((row, index) => (
                <React.Fragment key={row.value}>
                  <label>
                    <span className="field-label">Rs. {row.value}</span>
                    <input ref={(element) => { denominationInputRefs.current[index] = element; }} className="field" type="number" min="0" value={denominations[row.value] || ''} onChange={(event) => setDenominations((current) => ({ ...current, [row.value]: event.target.value }))} onKeyDown={(event) => moveBetweenDenominations(event, index)} />
                    <strong>{formatMoney(row.amount)}</strong>
                  </label>
                  {Number(row.value) === 1 && saveButton}
                </React.Fragment>
              ))}
              {!denominationRows.some(row => Number(row.value) === 1) && saveButton}
            </div>
          </section>

          <section className="panel">
            <div className="panel-header"><h3 className="panel-title">Automatic Closing Rows</h3></div>
            <div className="panel-body table-scroll">
              <table className="history-table handover-auto-table">
                <thead><tr><th>Details</th><th>Remarks</th><th>DR Rs</th><th>CR Rs</th></tr></thead>
                <tbody>
                  <tr>
                    <td>Counter Closing Cash</td>
                    <td>Automatically taken from Opening Cash</td>
                    <td></td>
                    <td><strong>{formatMoney(autoClosingCash)}</strong></td>
                  </tr>
                  {canViewSales && <><tr>
                    <td>Today Sale</td>
                    <td>Automatically taken from counter sales</td>
                    <td></td>
                    <td><strong>{formatMoney(autoTodaySale)}</strong></td>
                  </tr>
                  <tr>
                    <td><strong>Counter Closing Total</strong></td>
                    <td></td>
                    <td><strong>{formatMoney(drTotal)}</strong></td>
                    <td><strong>{formatMoney(crTotal)}</strong></td>
                  </tr></>}
                </tbody>
              </table>
            </div>
          </section>

          <div className="handover-total-strip">
            <div><span>Notes Cash Balance</span><strong>{formatMoney(cashBalance)}</strong></div>
            <div><span>Closing Cash</span><strong>{formatMoney(autoClosingCash)}</strong></div>
            {canViewSales && <><div><span>Today Sale</span><strong>{formatMoney(autoTodaySale)}</strong></div>
            <div><span>DR Total</span><strong>{formatMoney(drTotal)}</strong></div>
            <div><span>CR Total</span><strong>{formatMoney(crTotal)}</strong></div>
            <div className={Math.abs(varianceAmount) > 0.01 ? 'variance-warning' : ''}><span>Difference</span><strong>{formatMoney(varianceAmount)}</strong></div></>}
          </div>

          <label>
            <span className="field-label">Closing Notes</span>
            <input className="field" value={notes} onChange={(event) => setNotes(event.target.value)} placeholder="Optional remarks for this handover sheet" />
          </label>

        </div>
      </section>

      {!isCounterUser && (
        <section className="panel" ref={historySectionRef}>
          <div className="panel-header green">
            <h2 className="panel-title">Daily Handover Sheets Ledger</h2>
            <div className="handover-ledger-header-actions">
              <form className="report-filter-row" onSubmit={(event) => { event.preventDefault(); loadHistory(); }}>
                <label className="date-range-field"><span className="field-label">From</span><input className="field report-date-input" type="date" value={normalizeDateInput(historyFrom)} onChange={(event) => setHistoryFrom(normalizeDateInput(event.target.value))} /></label>
                <label className="date-range-field"><span className="field-label">To</span><input className="field report-date-input" type="date" value={normalizeDateInput(historyTo)} onChange={(event) => setHistoryTo(normalizeDateInput(event.target.value))} /></label>
                <button className="secondary-button" type="submit">Load</button>
                <button className="secondary-button" type="button" onClick={exportHistoryExcel}>Export Excel</button>
              </form>
              {onClose && <button className="close-action-button" type="button" onClick={onClose}>Close</button>}
            </div>
          </div>
          <div className="panel-body table-scroll">
            <table className="history-table">
              <thead><tr><th>Sale Date</th><th>Counter</th><th>Sheet</th><th>Sale</th><th>DR</th><th>CR</th><th>Cash Notes Balance</th><th>Difference</th><th>Handover</th><th>Added</th><th>Edited</th><th>Action</th></tr></thead>
              <tbody>
                {(history.rows || []).length === 0 ? (
                  <tr><td colSpan="12">No handover sheets saved for selected date range.</td></tr>
                ) : history.rows.map((row) => (
                  <tr key={row.id}>
                    <td>{formatDisplayDate(row.closing_date)}</td>
                    <td>Counter {row.counter_no}</td>
                    <td className="mono">{row.sheet_no}</td>
                    <td>{formatMoney(row.counter_sales)}</td>
                    <td>{formatMoney(row.dr_total)}</td>
                    <td>{formatMoney(row.cr_total)}</td>
                    <td><strong>{formatMoney(row.cash_balance)}</strong></td>
                    <td className={Math.abs(toNumber(row.variance_amount)) > 0.01 ? 'stock-low' : ''}>{formatMoney(row.variance_amount)}</td>
                    <td>{row.handed_over_by} to {row.taken_over_by}</td>
                    <td>{formatDateTime(row.created_at)}</td>
                    <td>{formatDateTime(row.updated_at)}</td>
                    <td><button className="secondary-button" type="button" onClick={() => viewSavedSheet(row)}>View</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      </div>
      <div className="print-area handover-print-area print-a4 print-thermal" role="region" aria-label="Print Preview">
        <div className="handover-print-sheet">
          <div className="thermal-brand-edge">Badizo</div>
          <h1>{shopName}</h1>
          <div className="handover-print-meta">
            <span>Date : {formatDisplayDate(date)}</span>
            <strong>Counter Handover Daily Sheet</strong>
            <span>Counter: {currentCounterLabel}</span>
          </div>
          {canViewSales && <><div className="handover-print-sale-row">
            <strong>{currentCounterLabel} sale Rs. {normalizeAmount(snapshot.counter_sales).toFixed(2)}</strong>
            <strong>All Counters sale Rs : {normalizeAmount(snapshot.all_counter_sales).toFixed(2)}</strong>
          </div>
          <div className="handover-print-sale-row">
            <strong>Exchange Bills {Number(snapshot.exchange_bill_count || 0)} / Rs. {normalizeAmount(snapshot.exchange_less).toFixed(2)}</strong>
            <strong>All Exchange {Number(snapshot.all_exchange_bill_count || 0)} / Rs. {normalizeAmount(snapshot.all_exchange_less).toFixed(2)}</strong>
          </div>
          <div className="handover-print-sale-row">
            <strong>Exchange Sale Rs. {normalizeAmount(snapshot.exchange_sale_total).toFixed(2)} Net Rs. {normalizeAmount(snapshot.exchange_net_total).toFixed(2)}</strong>
            <strong>All Ex Sale Rs. {normalizeAmount(snapshot.all_exchange_sale_total).toFixed(2)} Net Rs. {normalizeAmount(snapshot.all_exchange_net_total).toFixed(2)}</strong>
          </div>
          </>}
          <table>
            <thead><tr><th>Sno</th><th>Details</th><th>Remarks</th><th>DR Rs</th><th>CR Rs</th></tr></thead>
            <tbody>
              {handoverPrintEntryRows.map((entry, index) => (
                <tr key={index}>
                  <td>{index + 1}</td>
                  <td className="handover-details-cell">{entry.details}</td>
                  <td>{entry.remarks}</td>
                  <td>{entry.direction === 'DR' && normalizeAmount(entry.amount) ? normalizeAmount(entry.amount).toFixed(2) : ''}</td>
                  <td>{entry.direction === 'CR' && normalizeAmount(entry.amount) ? normalizeAmount(entry.amount).toFixed(2) : ''}</td>
                </tr>
              ))}
              <tr><td>24</td><td colSpan="4"><strong>Notes Dinomination</strong></td></tr>
              {handoverPrintDenominationRows.map((row, index) => (
                <tr key={`${row.value || 'blank'}-${index}`}>
                  <td>{25 + index}</td>
                  <td></td>
                  <td>{row.value ? `${Number(row.value).toFixed(0)} x ${row.qty || 0}` : ''}</td>
                  <td>{row.amount ? row.amount.toFixed(2) : ''}</td>
                  <td></td>
                </tr>
              ))}
              <tr><td>33</td><td>Counter Closing Cash</td><td></td><td></td><td>{autoClosingCash ? autoClosingCash.toFixed(2) : ''}</td></tr>
              {canViewSales && <><tr><td>34</td><td>To Day Sale</td><td></td><td></td><td>{autoTodaySale ? autoTodaySale.toFixed(2) : ''}</td></tr>
              <tr><td>35</td><td>Difference +/-</td><td></td><td>{handoverPrintDifferenceDr ? handoverPrintDifferenceDr.toFixed(2) : ''}</td><td className={handoverPrintDifferenceCr ? 'handover-negative-difference' : ''}>{handoverPrintDifferenceCr ? handoverPrintDifferenceCr.toFixed(2) : ''}</td></tr>
            </>}
            </tbody>
            {canViewSales && <tfoot>
              <tr><th>36</th><th>Counter closing Total</th><th></th><th>{handoverPrintTallyTotal.toFixed(2)}</th><th>{handoverPrintTallyTotal.toFixed(2)}</th></tr>
            </tfoot>}
          </table>
          <div className="handover-print-balance">
            <strong>Today Cash Notes Count Onwards Balance Rs. {cashBalance.toFixed(2)}</strong>
            <span>{moneyWords(cashBalance)}</span>
          </div>
          <div className="handover-signatures">
            <span>Taken Over By<br /><strong>{takenOverBy || '-'}</strong></span>
            <span>Checked Signature</span>
            <span>Handed Over By<br /><strong>{handedOverBy || '-'}</strong></span>
          </div>
        </div>
      </div>
    </div>
  );
}
