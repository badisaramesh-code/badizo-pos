import React, { useEffect, useMemo, useRef, useState } from 'react';
import { approveSensitiveBillingMode, fetchBarcodeTemplate, fetchSettings, generateBarcodePrn, previewBarcodePrn, printBarcodePrn, searchProducts, lookupExactProduct } from '../api/client';

const TEMPLATE_OPTIONS = [
  {
    name: 'tsc-244-pro-50x50-two-up.prn',
    label: '50 x 50 mm Two-Up',
    printer: 'TSC-244-Pro',
    help: 'One printer row prints two 50x50mm stickers side-by-side.'
  },
  {
    name: 'tsc-244-1-33x25-single.prn',
    label: '38 x 25 mm Two-Up',
    printer: 'TSC TE244',
    help: 'One printer row prints two 38x25mm stickers side-by-side.'
  },
  {
    name: 'tsc-te244-40x40-two-up.prn',
    label: '40 x 40 mm Two-Up',
    printer: 'TSC TE244',
    help: 'One printer row prints two 40x40mm stickers side-by-side.'
  },
  {
    name: 'tsc-244-2-jewellery-100x15-tail.prn',
    label: '100 x 15 mm Jewellery Tail',
    printer: 'TSC 244-2',
    help: '65mm printable tail split into price side and shop/address side.'
  }
];

const BARCODE_STORE_SETTINGS_KEY = 'badizo_barcode_store_settings';
const BARCODE_LABEL_FORMAT_KEY = 'badizo_barcode_label_format_v2';
const SERVER_BARCODE_LABEL_FORMAT_KEY = 'badizo_server_barcode_label_format_v1';
const BARCODE_PRINTER_SELECTIONS_KEY = 'badizo_barcode_printer_selections';
const DEFAULT_STORE_SETTINGS = {
  company: 'hyper fresh mart llp',
  address_line_1: 'H.NO: 3-41, Behind GV Mall, Morisetti Vari street',
  address_line_2: 'Sathupally, Khammam(dt), Telangana-507303',
  customer_care: 'Customer care: 08760 295000 - hyperfreshmart@gmail.com',
  phone: '08760 295000'
};

function loadBarcodeStoreSettings() {
  try {
    const raw = window.localStorage.getItem(BARCODE_STORE_SETTINGS_KEY);
    if (!raw) return DEFAULT_STORE_SETTINGS;
    return { ...DEFAULT_STORE_SETTINGS, ...JSON.parse(raw) };
  } catch (err) {
    return DEFAULT_STORE_SETTINGS;
  }
}

function todayStickerDate() {
  return new Date().toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric'
  }).replace(/ /g, '-').toUpperCase();
}

function moneyTwoDecimals(value) {
  const amount = Number(String(value ?? '').replace(/,/g, ''));
  if (!Number.isFinite(amount)) return String(value ?? '');
  return amount.toFixed(2);
}

function downloadTextFile(text, filename) {
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const url = window.URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.URL.revokeObjectURL(url);
}

function loadBarcodeLabelFormat(useServerPrinter = false) {
  try {
    const saved = window.localStorage.getItem(useServerPrinter ? SERVER_BARCODE_LABEL_FORMAT_KEY : BARCODE_LABEL_FORMAT_KEY);
    return TEMPLATE_OPTIONS.some((option) => option.name === saved)
      ? saved
      : 'tsc-244-1-33x25-single.prn';
  } catch (err) {
    return 'tsc-244-1-33x25-single.prn';
  }
}

function loadBarcodePrinterSelections(storageKey = BARCODE_PRINTER_SELECTIONS_KEY) {
  try {
    return JSON.parse(window.localStorage.getItem(storageKey) || window.localStorage.getItem(BARCODE_PRINTER_SELECTIONS_KEY) || '{}');
  } catch (err) {
    return {};
  }
}

function displayNumber(value, decimals = 2) {
  const amount = Number(String(value ?? '').replace(/,/g, ''));
  if (!Number.isFinite(amount)) return '0.00';
  return amount.toFixed(decimals);
}

export default function BarcodeStickersView({ isActive = false, onBackToProductForm, useServerPrinter = false, printerProfile = 'default' } = {}) {
  useEffect(() => {
    if (!isActive || !onBackToProductForm) return undefined;
    const handleProductShortcut = (event) => {
      if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.key.toLowerCase() === 'p') {
        event.preventDefault();
        onBackToProductForm();
      }
    };
    window.addEventListener('keydown', handleProductShortcut);
    return () => window.removeEventListener('keydown', handleProductShortcut);
  }, [isActive, onBackToProductForm]);
  const savedStoreSettings = loadBarcodeStoreSettings();
  const [screenMode, setScreenMode] = useState('print');
  const [templateName, setTemplateName] = useState(() => loadBarcodeLabelFormat(useServerPrinter));
  const [searchQuery, setSearchQuery] = useState('');
  const [suggestions, setSuggestions] = useState([]);
  const [selectedSearchIndex, setSelectedSearchIndex] = useState(0);
  const [isSearching, setIsSearching] = useState(false);
  const [setupUnlocked, setSetupUnlocked] = useState(false);
  const [setupPassword, setSetupPassword] = useState({ username: '', password: '' });
  const [form, setForm] = useState({
    product_name: '',
    barcode: '',
    mrp: '0.00',
    sale_price: '0.00',
    pkd_date: todayStickerDate(),
    qty: '1',
    unit: 'Nos',
    company: savedStoreSettings.company,
    address_line_1: savedStoreSettings.address_line_1,
    address_line_2: savedStoreSettings.address_line_2,
    customer_care: savedStoreSettings.customer_care,
    phone: savedStoreSettings.phone,
    stickerCount: ''
  });
  const [templateInfo, setTemplateInfo] = useState(null);
  const [prn, setPrn] = useState('');
  const [outputInfo, setOutputInfo] = useState(null);
  const [statusMessage, setStatusMessage] = useState('');
  const [errorMessage, setErrorMessage] = useState('');
  const [isPrinting, setIsPrinting] = useState(false);
  const [printingStickerCount, setPrintingStickerCount] = useState(null);
  const [activePrintJob, setActivePrintJob] = useState(null);
  const [isCancellingPrint, setIsCancellingPrint] = useState(false);
  const [barcodePrinterTemplates, setBarcodePrinterTemplates] = useState({});
  const printerStorageKey = `${BARCODE_PRINTER_SELECTIONS_KEY}:${printerProfile}`;
  const [printerSelections, setPrinterSelections] = useState(() => loadBarcodePrinterSelections(printerStorageKey));
  const [localPrinters, setLocalPrinters] = useState(null);
  const [localSystemName, setLocalSystemName] = useState('');
  const selectedTemplate = TEMPLATE_OPTIONS.find((option) => option.name === templateName) || TEMPLATE_OPTIONS[0];
  const selectedPrinterConfig = barcodePrinterTemplates[templateName] || {};
  const printerOptions = useMemo(() => localPrinters !== null ? localPrinters.map((printer) => printer.name) : [...new Set([
    ...Object.values(barcodePrinterTemplates).map((config) => String(config?.printer || '').trim()),
    ...TEMPLATE_OPTIONS.map((option) => option.printer)
  ].filter(Boolean))], [barcodePrinterTemplates, localPrinters]);
  const configuredPrinterName = selectedPrinterConfig.printer || selectedTemplate.printer;
  const selectedPrinterName = printerSelections[templateName]
    || (printerOptions.includes(configuredPrinterName) ? configuredPrinterName : '');
  const printBusyRef = useRef(false);
  const [preparedBatch, setPreparedBatch] = useState(null);
  const batchKey = JSON.stringify([printerStorageKey, templateName, form]);
  const reusableBatch = preparedBatch?.key === batchKey ? preparedBatch.result : null;
  const searchRef = useRef(null);
  const searchVersionRef = useRef(0);
  const appliedSearchRef = useRef(null);
  const keyboardSelectionRef = useRef(false);
  const stickerCountRef = useRef(null);
  const selectedProductRef = useRef(null);
  const systemName = localSystemName || window.location.hostname || '127.0.0.1';
  const labelColumnCount = templateName === 'tsc-244-2-jewellery-100x15-tail.prn' ? 1 : 2;

  useEffect(() => {
    loadBarcodePrinterSettings();
  }, []);

  useEffect(() => {
    if (isActive) refreshLocalPrinters();
  }, [isActive]);

  async function refreshLocalPrinters() {
    if (useServerPrinter || !window.badizoDesktop?.getBarcodePrinters) return;
    try {
      const result = await window.badizoDesktop.getBarcodePrinters();
      setLocalPrinters(result.printers || []);
      setLocalSystemName(result.systemName || '');
    } catch (err) {
      setLocalPrinters([]);
      setErrorMessage(err.message || 'Unable to read Windows printers on this computer.');
    }
  }

  useEffect(() => {
    const query = searchQuery.trim();
    if (screenMode !== 'print') return undefined;
    if (query === appliedSearchRef.current) return undefined;
    if (query.length < 3) {
      setSuggestions([]);
      setSelectedSearchIndex(0);
      return undefined;
    }

    const timer = window.setTimeout(() => {
      runLiveSearch(query);
    }, 120);
    return () => window.clearTimeout(timer);
  }, [searchQuery, screenMode]);

  useEffect(() => {
    selectedProductRef.current?.scrollIntoView({ block: 'nearest' });
  }, [selectedSearchIndex]);

  useEffect(() => {
    function handleWindowKeyDown(event) {
      if (screenMode !== 'print') return;
      if (event.key === 'F11') {
        event.preventDefault();
        loadHighlightedProduct();
      }
    }

    window.addEventListener('keydown', handleWindowKeyDown);
    return () => window.removeEventListener('keydown', handleWindowKeyDown);
  }, [screenMode, suggestions, selectedSearchIndex]);

  useEffect(() => {
    setPrn('');
    setOutputInfo(null);
    if (screenMode === 'setup' && setupUnlocked) {
      loadTemplate();
    } else {
      setTemplateInfo(null);
    }
  }, [templateName, screenMode, setupUnlocked]);

  useEffect(() => {
    if (screenMode === 'print') {
      resetStickerSelection();
      focusStickerSearch(12);
    }
  }, [screenMode]);

  useEffect(() => {
    if (!isActive || screenMode !== 'print') return undefined;
    const frame = window.requestAnimationFrame(() => {
      const input = searchRef.current;
      if (!input) return;
      input.focus({ preventScroll: true });
      input.setSelectionRange?.(input.value.length, input.value.length);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [isActive, screenMode]);

  function focusStickerSearch(attempts = 12) {
    const focusAttempt = (remaining) => {
      const input = searchRef.current;
      if (!input) {
        if (remaining > 1) window.setTimeout(() => focusAttempt(remaining - 1), 60);
        return;
      }
      input.focus({ preventScroll: true });
      const caretPosition = input.value.length;
      input.setSelectionRange?.(caretPosition, caretPosition);
      if (document.activeElement !== input && remaining > 1) {
        window.setTimeout(() => focusAttempt(remaining - 1), 60);
      }
    };
    window.requestAnimationFrame(() => focusAttempt(attempts));
  }

  async function loadBarcodePrinterSettings() {
    try {
      const settings = await fetchSettings();
      setBarcodePrinterTemplates(settings.barcode_printer_templates || {});
    } catch (err) {
      setBarcodePrinterTemplates({});
    }
  }

  function changePrinterName(printerName) {
    const nextSelections = { ...printerSelections, [templateName]: printerName };
    setPrinterSelections(nextSelections);
    window.localStorage.setItem(printerStorageKey, JSON.stringify(nextSelections));
    setPrn('');
    setOutputInfo(null);
  }

  async function loadTemplate() {
    try {
      const result = await fetchBarcodeTemplate(templateName);
      setTemplateInfo(result);
    } catch (err) {
      setErrorMessage(err.response?.data?.error || 'Unable to load PRN template.');
    }
  }

  async function unlockTemplateSetup(event) {
    event.preventDefault();
    setErrorMessage('');
    setStatusMessage('');
    try {
      await approveSensitiveBillingMode({
        username: setupPassword.username,
        password: setupPassword.password,
        reason: 'Barcode PRN template setup'
      });
      setSetupUnlocked(true);
      setSetupPassword({ username: '', password: '' });
      setStatusMessage('PRN Template Setup unlocked.');
    } catch (err) {
      setErrorMessage(err.response?.data?.error || 'Admin password required for PRN Template Setup.');
    }
  }

  function update(field, value) {
    setForm((current) => ({ ...current, [field]: value }));
  }

  function resetStickerSelection({ clearMessages = false } = {}) {
    setPrintingStickerCount(null);
    setSearchQuery('');
    setSuggestions([]);
    setSelectedSearchIndex(0);
    setForm((current) => ({
      ...current,
      product_name: '',
      barcode: '',
      mrp: '0.00',
      sale_price: '0.00',
      hsn_code: '',
      gst_percent: '0.00',
      sales_sgst_percent: '0.00',
      sales_cgst_percent: '0.00',
      sales_igst_percent: '0.00',
      discount_value: '0.00',
      discount_type: 'PERCENT',
      pkd_date: todayStickerDate(),
      qty: '1',
      unit: 'Nos',
      stickerCount: ''
    }));
    setPrn('');
    setOutputInfo(null);
    if (clearMessages) {
      setStatusMessage('');
      setErrorMessage('');
    }
    focusStickerSearch(12);
  }
  function changeTemplateName(nextTemplateName) {
    setTemplateName(nextTemplateName);
    try {
      window.localStorage.setItem(useServerPrinter ? SERVER_BARCODE_LABEL_FORMAT_KEY : BARCODE_LABEL_FORMAT_KEY, nextTemplateName);
    } catch (_err) {
      // Ignore storage failures; selection still works for the current screen.
    }
  }

  async function runLiveSearch(query) {
    const version = searchVersionRef.current;
    setIsSearching(true);
    try {
      const products = await searchProducts(query);
      if (version !== searchVersionRef.current) return;
      setSuggestions(products.slice(0, 80));
      setSelectedSearchIndex(0);
    } catch (_err) {
      if (version === searchVersionRef.current) setSuggestions([]);
    } finally {
      if (version === searchVersionRef.current) setIsSearching(false);
    }
  }

  function saveStoreSettings() {
    const settings = {
      company: form.company,
      address_line_1: form.address_line_1,
      address_line_2: form.address_line_2,
      customer_care: form.customer_care,
      phone: form.phone
    };
    window.localStorage.setItem(BARCODE_STORE_SETTINGS_KEY, JSON.stringify(settings));
    setStatusMessage('PRN store details saved. Refresh tarvata kuda same details vastayi.');
    setErrorMessage('');
  }

  function applyProduct(product) {
    searchVersionRef.current += 1;
    appliedSearchRef.current = product.barcode || product.product_name || '';
    keyboardSelectionRef.current = false;
    setIsSearching(false);
    setForm((current) => ({
      ...current,
      product_name: String(product.product_name || '').toUpperCase(),
      barcode: product.barcode || current.barcode,
      mrp: moneyTwoDecimals(product.mrp ?? 0),
      sale_price: moneyTwoDecimals(product.sale_price ?? product.mrp ?? 0),
      hsn_code: product.hsn_code || '',
      gst_percent: displayNumber(product.gst_percent || 0),
      sales_sgst_percent: displayNumber(product.sales_sgst_percent || 0),
      sales_cgst_percent: displayNumber(product.sales_cgst_percent || 0),
      sales_igst_percent: displayNumber(product.sales_igst_percent || 0),
      discount_value: displayNumber(product.discount_value || 0),
      discount_type: product.discount_type || 'PERCENT',
      pkd_date: todayStickerDate(),
      qty: '1',
      unit: product.unit_type || 'Nos'
    }));
    setSearchQuery(product.barcode || product.product_name || '');
    setSuggestions([]);
    setSelectedSearchIndex(0);
    setPrn('');
    setOutputInfo(null);
    setStatusMessage(`${product.product_name} loaded for sticker.`);
    setErrorMessage('');
    window.setTimeout(() => stickerCountRef.current?.focus(), 30);
  }

  async function searchAndLoadProduct(query = searchQuery) {
    const version = searchVersionRef.current;
    const cleaned = String(query || '').trim();
    if (!cleaned) {
      setErrorMessage('Scan barcode or type product name first.');
      return;
    }

    setErrorMessage('');
    setStatusMessage('');

    try {
      const exactProduct = await lookupExactProduct(cleaned);
      if (version !== searchVersionRef.current) return;
      if (exactProduct) {
        applyProduct(exactProduct);
        return;
      }
      const products = await searchProducts(cleaned);
      if (version !== searchVersionRef.current) return;
      if (!products.length) {
        setSuggestions([]);
        setErrorMessage('Product not found for this barcode/product name.');
        return;
      }
      const exact = products.find((product) => (
        String(product.barcode || '').toUpperCase() === cleaned.toUpperCase()
        || String(product.product_code || '').toUpperCase() === cleaned.toUpperCase()
      ));
      if (exact) {
        applyProduct(exact);
        return;
      }
      setSuggestions(products.slice(0, 80));
      setSelectedSearchIndex(0);
      setStatusMessage(`${products.length} products found. Select one product.`);
    } catch (err) {
      setErrorMessage(err.response?.data?.error || 'Unable to load product from barcode/product name.');
    }
  }

  function moveSelectedProduct(direction) {
    if (!suggestions.length) return;
    keyboardSelectionRef.current = true;
    setSelectedSearchIndex((current) => {
      const next = current + direction;
      if (next < 0) return suggestions.length - 1;
      if (next >= suggestions.length) return 0;
      return next;
    });
  }

  function loadHighlightedProduct() {
    const product = suggestions[selectedSearchIndex];
    if (product) applyProduct(product);
  }

  function handleSearchKeyDown(event) {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      moveSelectedProduct(1);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      moveSelectedProduct(-1);
      return;
    }
    if (event.key === 'F11') {
      event.preventDefault();
      loadHighlightedProduct();
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      if (suggestions.length && keyboardSelectionRef.current) {
        loadHighlightedProduct();
      } else {
        searchAndLoadProduct();
      }
    }
  }

  function handleStickerCountKeyDown(event) {
    if (event.key === 'Enter') {
      event.preventDefault();
      generatePrn({ sendToPrinter: true });
    }
  }

  async function previewLabel() {
    try {
      const result = await previewBarcodePrn({ ...form, template_name: templateName });
      setPrn(result.prn);
      setOutputInfo(null);
      setErrorMessage('');
      setStatusMessage('Test label ready to copy.');
    } catch (err) {
      setErrorMessage(err.response?.data?.error || 'Unable to preview label.');
    }
  }

  async function generatePrn({ sendToPrinter = false } = {}) {
    if (printBusyRef.current) return;
    setErrorMessage('');
    setStatusMessage('');
    if (!form.barcode || !form.product_name) {
      setErrorMessage('Scan/search a product before printing sticker.');
      return;
    }
    if (sendToPrinter && !selectedPrinterName) {
      setErrorMessage('Select the Windows printer used for the working test page, then print.');
      return;
    }
    printBusyRef.current = true;
    setIsPrinting(true);
    const printStartedAt = Date.now();
    const printSearchVersion = searchVersionRef.current;
    if (sendToPrinter) setPrintingStickerCount(form.stickerCount);
    try {
      // Check the local queue before generating a file, which also adds stock.
      if (sendToPrinter && !useServerPrinter && window.badizoDesktop?.getBarcodePrinters) {
        const local = await window.badizoDesktop.getBarcodePrinters();
        if (!local.printers?.some((printer) => printer.name === selectedPrinterName)) {
          setLocalPrinters(local.printers || []);
          throw new Error('Selected printer is no longer installed. Refresh Printers and select the working Windows printer.');
        }
      }
      const result = reusableBatch || await generateBarcodePrn({
        ...form,
        mrp: moneyTwoDecimals(form.mrp),
        sale_price: moneyTwoDecimals(form.sale_price),
        template_name: templateName,
        printer_name: selectedPrinterName
      });
      setPreparedBatch({ key: batchKey, result });
      setPrn(result.prn || '');
      setOutputInfo(result);
      if (!sendToPrinter) {
        setStatusMessage(`Sticker print file ready and report saved: ${result.output_name}. Stock: ${result.old_stock_qty} + ${result.sticker_count} = ${result.new_stock_qty}. Printer: ${result.printer_name || selectedPrinterName}`);
        return;
      }

      try {
        const localShareName = selectedPrinterName;
        const printResult = !useServerPrinter && window.badizoDesktop?.printBarcodePrn
          ? await window.badizoDesktop.printBarcodePrn({
            prn: result.prn,
            shareName: localShareName
          })
          : await printBarcodePrn({
            output_name: result.output_name,
            template_name: result.template_name,
            printer_name: selectedPrinterName
          });
        // Keep the successful queue across logout and future app sessions.
        const nextSelections = { ...printerSelections, [templateName]: selectedPrinterName };
        setPrinterSelections(nextSelections);
        try { window.localStorage.setItem(printerStorageKey, JSON.stringify(nextSelections)); } catch (_err) { }
        setPreparedBatch(null);
        setOutputInfo({ ...result, ...printResult });
        setActivePrintJob(printResult.job_token ? { jobToken: printResult.job_token, shareName: localShareName } : null);
        setStatusMessage(`${result.sticker_count} sticker(s) sent to ${printResult.printer_name || selectedPrinterName}. Stock: ${result.old_stock_qty} + ${result.sticker_count} = ${result.new_stock_qty}. File: ${result.output_name}`);
        setSuggestions([]);
        if (printResult.queue_completed !== true) {
          const remainingMs = 10000 - (Date.now() - printStartedAt);
          if (remainingMs > 0) await new Promise(resolve => window.setTimeout(resolve, remainingMs));
        }
        if (searchVersionRef.current === printSearchVersion) {
          searchVersionRef.current += 1;
          appliedSearchRef.current = null;
          keyboardSelectionRef.current = false;
          setIsSearching(false);
          setSearchQuery('');
          setSuggestions([]);
          setSelectedSearchIndex(0);
          setForm(current => ({ ...current, barcode: '', product_name: '', stickerCount: '' }));
          focusStickerSearch(12);
        }
      } catch (printErr) {
        setErrorMessage(printErr.response?.data?.error || printErr.message || 'Sticker file was created, but Windows could not send it to the printer.');
        setStatusMessage(`Stock recorded. Check the Windows queue for this batch before sending the saved labels again. File: ${result.output_name}`);
      }
    } catch (err) {
      setErrorMessage(err.response?.data?.error || err.message || 'Unable to generate PRN.');
    } finally {
      printBusyRef.current = false;
      setIsPrinting(false);
      setPrintingStickerCount(null);
    }
  }


  async function cancelActivePrint() {
    if (!activePrintJob || !window.badizoDesktop?.cancelBarcodePrint) return;
    setIsCancellingPrint(true);
    setErrorMessage('');
    try {
      const result = await window.badizoDesktop.cancelBarcodePrint(activePrintJob);
      setActivePrintJob(null);
      resetStickerSelection();
      setStatusMessage(result.cancelled ? 'Pending barcode stickers cancelled. You can now send a fresh print.' : 'Barcode print already completed or was not found in the queue.');
      focusStickerSearch(12);
    } catch (err) {
      setErrorMessage(err.message || 'Unable to cancel the barcode print job.');
    } finally {
      setIsCancellingPrint(false);
    }
  }
  function copyPrn() {
    if (!prn) return;
    window.navigator.clipboard?.writeText(prn);
    setStatusMessage('PRN copied.');
  }

  function openStickerPrint() {
    setScreenMode('print');
    setSetupUnlocked(false);
    setSetupPassword({ username: '', password: '' });
    setTemplateInfo(null);
    setPrn('');
    setOutputInfo(null);
    setErrorMessage('');
    setStatusMessage('');
    resetStickerSelection();
  }

  function openTemplateSetup() {
    setScreenMode('setup');
    setSetupUnlocked(false);
    setSetupPassword({ username: '', password: '' });
    setTemplateInfo(null);
    setPrn('');
    setOutputInfo(null);
    setErrorMessage('');
    setStatusMessage('');
  }

  const stickerRows = useMemo(() => {
    const fields = [
      ['product_name', 'Product Name'],
      ['barcode', 'Barcode 128'],
      ['mrp', 'MRP'],
      ['sale_price', 'Price'],
      ['pkd_date', 'Packed Date'],
      ['qty', 'Qty'],
      ['unit', 'Unit']
    ];
    return fields;
  }, []);

  return (
    <div className="form-stack">
      {screenMode === 'print' ? (
      <section className="panel barcode-workstation-panel">
        <div className="panel-body form-stack barcode-workstation">
          {errorMessage && <div className="alert-box">{errorMessage}</div>}
          {statusMessage && <div className="change-box">{statusMessage}</div>}
          {outputInfo?.output_path && (
            <div className="file-path-box">{outputInfo.output_path}</div>
          )}

          <div className="barcode-entry-layout">
            <div className="barcode-left-workspace">
              <div className="panel-header green barcode-compact-header">
                <div>
                  <h2 className="panel-title">Barcode Sticker Print</h2>
                  <span className="panel-subtitle">Search product, F11 load, enter sticker count, print</span>
                </div>
                <div className="barcode-header-actions">
                  <div className="barcode-mode-row barcode-mode-row-inline">
                    <button
                      className={`segment-button ${screenMode === 'print' ? 'active' : ''}`}
                      type="button"
                      onClick={openStickerPrint}
                    >
                      Sticker Print
                    </button>
                    <button
                      className={`segment-button ${screenMode === 'setup' ? 'active' : ''}`}
                      type="button"
                      onClick={openTemplateSetup}
                    >
                      PRN Template Setup
                    </button>
                  </div>
                  <button className="secondary-button" type="button" onClick={() => searchRef.current?.focus()}>Focus Search</button>
                  {onBackToProductForm && <button className="close-action-button" type="button" onClick={onBackToProductForm} aria-keyshortcuts="Alt+P">Back to Add / Edit Product (Alt+P)</button>}
                </div>
              </div>

              <div className="barcode-entry-form">
              <label><span className="field-label">Barcode</span><input className="field" value={form.barcode} onChange={(event) => {
                searchVersionRef.current += 1;
                update('barcode', event.target.value.toUpperCase());
              }} onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  searchAndLoadProduct(form.barcode);
                }
              }} /></label>
              <label className="wide-field"><span className="field-label">Product</span><input className="field" value={form.product_name} onChange={(event) => update('product_name', event.target.value.toUpperCase())} /></label>
              <label><span className="field-label">Packing Date</span><input className="field" value={form.pkd_date} onChange={(event) => update('pkd_date', event.target.value.toUpperCase())} /></label>
              <label><span className="field-label">Unit</span><input className="field" value={form.unit} onChange={(event) => update('unit', event.target.value)} /></label>
              <label><span className="field-label">MRP</span><input className="field" value={form.mrp} readOnly /></label>
              <label><span className="field-label">Base Rate</span><input className="field" value={form.sale_price} readOnly /></label>
              <label><span className="field-label">Net Rate</span><input className="field" value={form.sale_price} readOnly /></label>
              <label><span className="field-label">HSN Code</span><input className="field" value={form.hsn_code || ''} readOnly /></label>
              <label><span className="field-label">New Sales Rate</span><input className="field" value={form.sale_price} readOnly /></label>
              <label><span className="field-label">New Discount</span><input className="field" value={form.discount_value || '0.00'} readOnly /></label>
              <label><span className="field-label">New Discount Type</span><input className="field" value={form.discount_type || 'PERCENT'} readOnly /></label>
              <label><span className="field-label">New GST</span><input className="field" value={form.gst_percent || '0'} readOnly /></label>
              <label className="sticker-count-field">
                <span className="field-label">Quantity / Stickers</span>
                <input ref={stickerCountRef} className="field" type="number" min="1" step="1"
                  value={printingStickerCount ?? form.stickerCount}
                  readOnly={printingStickerCount !== null}
                  style={printingStickerCount !== null ? { color: '#b91c1c' } : undefined}
                  onChange={(event) => update('stickerCount', event.target.value)}
                  onKeyDown={handleStickerCountKeyDown} />
              </label>
              <button className="primary-button" type="button" onClick={() => generatePrn({ sendToPrinter: true })} disabled={isPrinting}>
                {isPrinting ? 'Printing labels…' : reusableBatch ? 'Print Saved Labels' : 'Print Barcode Labels'}
              </button>
              <button className="danger-button" type="button" onClick={cancelActivePrint} disabled={!activePrintJob || isPrinting || isCancellingPrint}>
                {isCancellingPrint ? 'Cancelling...' : 'Cancel Print'}
              </button>
              <div className="barcode-search-strip barcode-search-under-print">
                <input
                  ref={searchRef}
                  autoFocus
                  className="field barcode-live-search"
                  value={searchQuery}
                  onChange={(event) => {
                    searchVersionRef.current += 1;
                    appliedSearchRef.current = null;
                    keyboardSelectionRef.current = false;
                    setSuggestions([]);
                    setSearchQuery(event.target.value);
                  }}
                  onKeyDown={handleSearchKeyDown}
                  placeholder="Type 3+ letters/code or scan barcode"
                />
                <button className="secondary-button" type="button" onClick={() => searchAndLoadProduct()}>Find</button>
                <button className="secondary-button" type="button" onClick={() => resetStickerSelection({ clearMessages: true })}>Clear</button>

                <span className="barcode-search-status">{isSearching ? 'Searching...' : `${suggestions.length} products`}</span>
              </div>
              </div>
            </div>

            <div className="barcode-printer-card">
              <label>
                <span className="field-label">Printer Name</span>
                <select className="select" value={selectedPrinterName} onChange={(event) => changePrinterName(event.target.value)}>
                  <option value="">Select Windows printer</option>
                  {selectedPrinterName && !printerOptions.includes(selectedPrinterName) && <option value={selectedPrinterName}>{selectedPrinterName} (saved printer)</option>}
                  {printerOptions.map((printerName) => <option key={printerName} value={printerName}>{printerName}</option>)}
                </select>
              </label>
              <label><span className="field-label">System Name</span><input className="field" value={systemName} readOnly /></label>
              <label>
                <span className="field-label">Label Format</span>
                <select className="select" value={templateName} onChange={(event) => changeTemplateName(event.target.value)}>
                  {TEMPLATE_OPTIONS.map((option) => (
                    <option key={option.name} value={option.name}>{option.label}</option>
                  ))}
                </select>
              </label>
              <label><span className="field-label">Sticker Size</span><input className="field" value={selectedTemplate.label} readOnly /></label>
              <label><span className="field-label">Column Count</span><input className="field" value={labelColumnCount} readOnly /></label>
              <div className="barcode-printer-actions">
                {!useServerPrinter && window.badizoDesktop?.getBarcodePrinters && <button className="secondary-button" type="button" onClick={refreshLocalPrinters} disabled={isPrinting}>Refresh Printers</button>}
                <button className="secondary-button" type="button" onClick={() => generatePrn()} disabled={isPrinting}>Create File</button>
                <button className="secondary-button" type="button" onClick={() => prn && downloadTextFile(prn, outputInfo?.output_name || 'barcode-sticker.prn')} disabled={!prn}>Download</button>
              </div>
            </div>
          </div>

          <div className="barcode-product-grid-wrap">
            <table className="history-table barcode-product-grid-table">
              <thead>
                <tr>
                  <th>Product Code</th>
                  <th>Barcode</th>
                  <th>Description</th>
                  <th>Product Name</th>
                  <th>Unit</th>
                  <th>HSN Code</th>
                  <th>MRP</th>
                  <th>Rate</th>
                  <th>Discount</th>
                  <th>Disc Type</th>
                  <th>Net Rate</th>
                  <th>Sales GST</th>
                  <th>Sales SGST</th>
                  <th>Sales CGST</th>
                  <th>Sales IGST</th>
                  <th>Stock</th>
                  <th>Purchase Rate</th>
                </tr>
              </thead>
              <tbody>
                {suggestions.map((product, index) => {
                  const active = index === selectedSearchIndex;
                  return (
                    <tr
                      key={product.barcode}
                      ref={active ? selectedProductRef : null}
                      className={active ? 'selected-row' : ''}
                      onClick={() => applyProduct(product)}
                      onMouseEnter={() => setSelectedSearchIndex(index)}
                      onDoubleClick={() => applyProduct(product)}
                    >
                      <td>{product.product_code || ''}</td>
                      <td className="mono">{product.barcode}</td>
                      <td>{product.alias_names || product.product_group || ''}</td>
                      <td><strong>{product.product_name}</strong></td>
                      <td>{product.unit_type || 'Nos'}</td>
                      <td>{product.hsn_code || ''}</td>
                      <td>{displayNumber(product.mrp)}</td>
                      <td>{displayNumber(product.sale_price)}</td>
                      <td>{displayNumber(product.discount_value)}</td>
                      <td>{product.discount_type || 'PERCENT'}</td>
                      <td>{displayNumber(product.sale_price)}</td>
                      <td>{displayNumber(product.gst_percent)}</td>
                      <td>{displayNumber(product.sales_sgst_percent)}</td>
                      <td>{displayNumber(product.sales_cgst_percent)}</td>
                      <td>{displayNumber(product.sales_igst_percent)}</td>
                      <td>{displayNumber(product.stock_qty, 3)}</td>
                      <td>{displayNumber(product.purchase_price)}</td>
                    </tr>
                  );
                })}
                {!suggestions.length && (
                  <tr>
                    <td colSpan="17">Search 3 letters/code to view products. Use arrow keys, mouse, or F11 to load selected product.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          <div className="barcode-bottom-preview">
            <StickerPreview form={form} templateName={templateName} />
            <div className="change-box">
              Output printer: <strong>{selectedPrinterName}</strong>. Print history is saved in Reports - Barcode Stickers.
            </div>
          </div>
        </div>
      </section>
      ) : (
      <div className="barcode-grid">
        <section className="panel">
          <div className="panel-header green">
            <h2 className="panel-title">PRN Template Setup</h2>
            {onBackToProductForm && <button className="close-action-button" type="button" onClick={onBackToProductForm} aria-keyshortcuts="Alt+P">Back to Add / Edit Product (Alt+P)</button>}
            <div className="barcode-mode-row barcode-mode-row-inline">
              <button
                className={`segment-button ${screenMode === 'print' ? 'active' : ''}`}
                type="button"
                onClick={openStickerPrint}
              >
                Sticker Print
              </button>
              <button
                className={`segment-button ${screenMode === 'setup' ? 'active' : ''}`}
                type="button"
                onClick={openTemplateSetup}
              >
                PRN Template Setup
              </button>
            </div>
          </div>
          <div className="panel-body form-stack">
            {errorMessage && <div className="alert-box">{errorMessage}</div>}
            {statusMessage && <div className="change-box">{statusMessage}</div>}

            {!setupUnlocked ? (
              <form className="form-stack" onSubmit={unlockTemplateSetup}>
                <div className="alert-box">
                  PRN template setup is for admin/server use only. Unlock this screen, create/check the size template, keep the PRN template in the system folder, then close this screen.
                </div>
                <label>
                  <span className="field-label">Admin Username</span>
                  <input className="field" value={setupPassword.username} onChange={(event) => setSetupPassword((current) => ({ ...current, username: event.target.value }))} autoComplete="username" />
                </label>
                <label>
                  <span className="field-label">Password</span>
                  <input className="field" type="password" value={setupPassword.password} onChange={(event) => setSetupPassword((current) => ({ ...current, password: event.target.value }))} autoComplete="current-password" />
                </label>
                <button className="primary-button" type="submit">Unlock PRN Setup</button>
              </form>
            ) : (
              <>
                <label>
                  <span className="field-label">Sticker Size / Template</span>
                  <select className="select" value={templateName} onChange={(event) => changeTemplateName(event.target.value)}>
                    {TEMPLATE_OPTIONS.map((option) => (
                      <option key={option.name} value={option.name}>{option.label}</option>
                    ))}
                  </select>
                </label>
                <div className="change-box">
                  Printer Name: <strong>{selectedPrinterName}</strong> | {selectedTemplate.help}
                </div>
                <div className="change-box">
                  Edit these sample values only for PRN template testing. Store sticker print screen will still auto-fill product data.
                </div>
                <div className="two-column-form">
                  {stickerRows.map(([field, label]) => (
                    <label key={field}>
                      <span className="field-label">{label}</span>
                      <input
                        className="field"
                        value={form[field]}
                        onChange={(event) => update(field, field === 'product_name' ? event.target.value.toUpperCase() : event.target.value)}
                      />
                    </label>
                  ))}
                  <label>
                    <span className="field-label">How many test stickers?</span>
                    <input
                      className="field"
                      type="number"
                      min="1"
                      step="1"
                      value={form.stickerCount}
                      onChange={(event) => update('stickerCount', event.target.value)}
                    />
                  </label>
                </div>
                <div className="two-column-form">
                  <label>
                    <span className="field-label">Store Name</span>
                    <input className="field" value={form.company} onChange={(event) => update('company', event.target.value)} />
                  </label>
                  <label>
                    <span className="field-label">Phone Number</span>
                    <input className="field" value={form.phone} onChange={(event) => update('phone', event.target.value)} />
                  </label>
                  <label>
                    <span className="field-label">Address Line 1</span>
                    <input className="field" value={form.address_line_1} onChange={(event) => update('address_line_1', event.target.value)} />
                  </label>
                  <label>
                    <span className="field-label">Address Line 2</span>
                    <input className="field" value={form.address_line_2} onChange={(event) => update('address_line_2', event.target.value)} />
                  </label>
                  <label className="wide-field">
                    <span className="field-label">Customer Care Line</span>
                    <input className="field" value={form.customer_care} onChange={(event) => update('customer_care', event.target.value)} />
                  </label>
                </div>
                <button className="primary-button" type="button" onClick={saveStoreSettings}>Save Store Details</button>
                {templateInfo && (
                  <div className="change-box barcode-template-path-box">
                    <span>Template file:</span>
                    <strong>{templateInfo.template_path}</strong>
                  </div>
                )}
                <button className="secondary-button" type="button" onClick={loadTemplate}>Reload Template</button>
                <button className="secondary-button" type="button" onClick={previewLabel}>Create Test PRN From Current Product</button>
                <button className="secondary-button" type="button" onClick={copyPrn} disabled={!prn}>Copy Test PRN</button>
                <button className="secondary-button" type="button" onClick={() => {
                  setSetupUnlocked(false);
                  setTemplateInfo(null);
                  setPrn('');
                }}>Close PRN Setup</button>
              </>
            )}
          </div>
        </section>

        <section className="panel">
          <div className="panel-header green"><h2 className="panel-title">{selectedTemplate.label} Template Preview</h2></div>
          <div className="panel-body barcode-preview-wrap">
            <StickerPreview form={form} templateName={templateName} />
            <pre className="prn-output">
              {setupUnlocked
                ? (prn || templateInfo?.template || `Template file will load from barcode/templates/${templateName}`)
                : 'Unlock PRN Template Setup to view template details.'}
            </pre>
          </div>
        </section>
      </div>
      )}
    </div>
  );
}

function StickerPreview({ form, templateName }) {
  if (templateName === 'tsc-244-1-33x25-single.prn') {
    return (
<div className="sticker-preview sticker-preview-33x25">
  <strong className="sticker-product">{form.product_name}</strong>
  <div className="barcode-bars small"></div>
  <div className="mono sticker-code">{form.barcode}</div>
  <div className="sticker-price-row">
    <strong>MRP {form.mrp}</strong>
    <strong>Price {form.sale_price}</strong>
  </div>
  <div className="tax-note">Inclusive of all taxes</div>
  <div className="tax-note">Date: {form.pkd_date}</div>
  <div className="sticker-meta-row">Qty: {form.qty} {form.unit}</div>
  <div className="sticker-divider"></div>
  <strong className="sticker-store">{form.company}</strong>
  <small>{form.address_line_1}<br />Ph: {form.phone}</small>
</div>    );
  }

  if (templateName === 'tsc-244-2-jewellery-100x15-tail.prn') {
    const shortName = String(form.product_name || '').toUpperCase().slice(0, 25);
    return (
      <div className="sticker-preview sticker-preview-jewellery">
        <div className="jewellery-side">
          <strong className="jewellery-product-name">{shortName}</strong>
          <strong>MRP {form.mrp}</strong>
          <strong>Price {form.sale_price}</strong>
          <div className="barcode-bars jewellery-bars"></div>
          <span className="mono">{form.barcode}</span>
        </div>
        <div className="jewellery-side shop-side">
          <strong>{form.company}</strong>
          <span>{form.address_line_1}</span>
          <span>{form.address_line_2}</span>
          <span>Ph: {form.phone}</span>
        </div>
      </div>
    );
  }

  return (
    <div className="sticker-preview sticker-preview-wide">
      <strong className="sticker-product">{form.product_name}</strong>
      <div className="barcode-bars"></div>
      <div className="mono sticker-code">{form.barcode}</div>
      <div className="sticker-price-row"><strong>MRP Rs: {form.mrp}</strong><strong>Price Rs: {form.sale_price}</strong></div>
      <div>[ Inclusive of all taxes ]</div>
      <div className="sticker-price-row sticker-meta-row"><span>Pkd. Date: {form.pkd_date}</span><span>Qty: {form.qty} {form.unit}</span></div>
      <div className="sticker-divider"></div>
      <strong className="sticker-store">{form.company}</strong>
      <small>{form.address_line_1}<br />{form.address_line_2}<br />{form.customer_care}</small>
    </div>
  );
}
