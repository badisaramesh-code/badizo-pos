import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { Simulate } from 'react-dom/test-utils';
import BillingTerminalView from './BillingTerminalView';
import PrintableInvoice from './PrintableInvoice';
import * as api from '../api/client';

jest.mock('../api/client', () => ({ ...jest.createMockFromModule('../api/client'), checkoutRecoveryEnabled: true }));
jest.mock('./PrintableInvoice', () => jest.fn(() => null));
jest.mock('./PrintableQuotation', () => () => null);
jest.mock('../utils/saleReportPdf', () => ({ saveSaleReportPdf: jest.fn() }));
jest.mock('../utils/browserReceiptPrinter', () => ({ connectBrowserPrinter: jest.fn(), printOnLocalReceiptPrinter: jest.fn() }));

let container, root;
const conflict = { response: { status: 409, data: { code: 'PRICE_CHANGED', error: 'Rate updated' } } };
const completeButton = () => [...container.querySelectorAll('button')].find(el => el.textContent === 'Complete Sale');

async function mount({ paymentMode = 'Cash', received = '200', billingMode = 'RETAIL_LOCAL', cart } = {}) {
  localStorage.setItem('badizo_pos_active_draft', JSON.stringify({
    username: 'counter1', counterNo: 1, systemNo: 1, invoiceNo: 'UNSAVED', billingMode,
    cart: cart || [{ barcode: 'COLGATE', product_name: 'Colgate', sale_price: 100, mrp: 150, quantity: 1, gst_percent: 18 }],
    paymentMode, paymentConfirmed: true, customerPhone: 'NO',
    checkoutRequestId: 'old-request-123456', cashReceived: received
  }));
  await act(async () => root.render(<BillingTerminalView isActive />));
}

beforeEach(() => {
  global.IS_REACT_ACT_ENVIRONMENT = true;
  jest.useFakeTimers();
  localStorage.clear();
  for (const value of Object.values(api)) if (jest.isMockFunction(value)) value.mockReset().mockResolvedValue([]);
  api.getStoredUser.mockReturnValue({ username: 'counter1', role: 'COUNTER', counter_no: 1, system_no: 1 });
  api.pendingCheckout.mockReturnValue(null);
  api.fetchSettings.mockResolvedValue({ loyalty_enabled: false });
  api.fetchNextInvoice.mockResolvedValue({ invoice_no: 'NEXT' });
  api.fetchInvoiceDetails.mockRejectedValue({ response: { status: 404 } });
  api.pingBackendHealth.mockResolvedValue(true);
  PrintableInvoice.mockClear();
  container = document.createElement('div'); document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.querySelectorAll('iframe').forEach(frame => frame.remove());
  jest.useRealTimers();
  delete global.IS_REACT_ACT_ENVIRONMENT;
});

test.each([70, 120])('server rate change to %s automatically retries cash and prints the new rate', async price => {
  api.checkout.mockRejectedValueOnce(conflict).mockResolvedValueOnce({ invoice_no: 'SAVED', free_items: [] });
  api.lookupExactProduct.mockResolvedValue({ barcode: 'COLGATE', sale_price: price, mrp: 150 });
  await mount();
  await act(async () => Simulate.click(completeButton()));
  expect(api.checkout).toHaveBeenCalledTimes(2);
  const [oldPayload] = api.checkout.mock.calls[0];
  const [newPayload] = api.checkout.mock.calls[1];
  expect(newPayload.grand_total).toBe(price.toFixed(2));
  expect(newPayload.items[0].sale_price).toBe(price);
  expect(newPayload.checkout_request_id).not.toBe(oldPayload.checkout_request_id);
  expect(newPayload.change_returned).toBe((200 - price).toFixed(2));
  const invoice = PrintableInvoice.mock.calls.map(([props]) => props.invoice).find(value => value.invoiceNo === 'SAVED');
  expect(invoice.items[0].unitPrice).toBe(price);
  expect(invoice.totals.grand).toBe(price);
  expect(invoice.changeReturned).toBe(200 - price);
});

test.each([['WHOLESALE_LOCAL', '455.00'], ['RETAIL_LOCAL', '460.00']])(
  '%s shows the correct billing rate at quantity six',
  async (billingMode, expectedRate) => {
    await mount({
      billingMode,
      cart: [{
        barcode: '8904083300458', product_name: 'MILKY MIST MALAI PANEER',
        sale_price: 475, mrp: 475, wholesale_price: 455, qty_3_price: 465,
        qty_6_price: 460, qty_12_price: 455, quantity: 6, gst_percent: 5
      }]
    });
    expect(container.querySelector('tbody tr').textContent).toContain(expectedRate);
  }
);

test('clock ticks and quantity edits skip receipt rendering until native print requests the latest bill', async () => {
  await mount();
  await act(async () => jest.advanceTimersByTime(1000));
  const previousTime = container.querySelector('.live-time-chip').textContent;
  const initialChecks = api.pendingCheckout.mock.calls.length;
  await act(async () => jest.advanceTimersByTime(1000));
  expect(container.querySelector('.live-time-chip').textContent).not.toBe(previousTime);
  expect(api.pendingCheckout).toHaveBeenCalledTimes(initialChecks);
  const quantity = container.querySelector('tbody tr td:nth-child(7) input');
  await act(async () => Simulate.change(quantity, { target: { value: '2' } }));
  expect(PrintableInvoice).not.toHaveBeenCalled();
  await act(async () => window.dispatchEvent(new Event('beforeprint')));
  expect(PrintableInvoice.mock.calls.at(-1)[0].invoice.items[0].quantity).toBe(2);
  await act(async () => window.dispatchEvent(new Event('afterprint')));
  PrintableInvoice.mockClear();
  await act(async () => Simulate.change(quantity, { target: { value: '3' } }));
  expect(PrintableInvoice).not.toHaveBeenCalled();
});

test('increased rate with insufficient cash updates the cart and asks for the balance without another POST', async () => {
  api.checkout.mockRejectedValueOnce(conflict);
  api.lookupExactProduct.mockResolvedValue({ barcode: 'COLGATE', sale_price: 120, mrp: 150 });
  await mount({ received: '100' });
  await act(async () => Simulate.click(completeButton()));
  expect(api.checkout).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain('Cash received must be equal to or greater than the bill total.');
  expect(container.textContent).toContain('120.00');
  expect(api.pendingCheckout()).toBeNull();
});

test('UPI rate changes update the bill and require confirmation of the revised payment', async () => {
  api.checkout.mockRejectedValueOnce(conflict);
  api.lookupExactProduct.mockResolvedValue({ barcode: 'COLGATE', sale_price: 70, mrp: 150 });
  await mount({ paymentMode: 'UPI' });
  await act(async () => Simulate.click(completeButton()));
  expect(api.checkout).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain('Rates updated from the server. Check the revised total');
  const confirmation = [...container.querySelectorAll('input[type="checkbox"]')].find(el => el.parentElement.textContent.includes('Payment received on UPI'));
  expect(confirmation.checked).toBe(false);
  expect(container.textContent).toContain('70.00');
});

test('an uncertain checkout does not fetch new prices or change its request identity', async () => {
  api.checkout.mockRejectedValueOnce({ code: 'ECONNABORTED', message: 'timeout' });
  await mount();
  await act(async () => Simulate.click(completeButton()));
  expect(api.checkout).toHaveBeenCalledTimes(1);
  expect(api.lookupExactProduct).not.toHaveBeenCalled();
  expect(api.checkout.mock.calls[0][0].checkout_request_id).toBe('old-request-123456');
  expect(container.textContent).toContain('timeout');
});

test('failed price refresh retains the cart and re-enables Complete Sale', async () => {
  api.checkout.mockRejectedValueOnce(conflict);
  api.lookupExactProduct.mockRejectedValueOnce(new Error('Rate service unavailable'));
  await mount();
  await act(async () => Simulate.click(completeButton()));
  expect(api.checkout).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain('Rate service unavailable');
  expect(container.textContent).toContain('Colgate');
  expect(completeButton().disabled).toBe(false);
});

test('cashier edits made during a rate lookup are not overwritten or submitted automatically', async () => {
  let finishLookup;
  api.checkout.mockRejectedValueOnce(conflict);
  api.lookupExactProduct.mockImplementationOnce(() => new Promise(resolve => { finishLookup = resolve; }));
  await mount();
  await act(async () => Simulate.click(completeButton()));
  const quantity = container.querySelector('tbody tr td:nth-child(7) input');
  await act(async () => Simulate.change(quantity, { target: { value: '2' } }));
  await act(async () => finishLookup({ barcode: 'COLGATE', sale_price: 70, mrp: 150 }));
  expect(api.checkout).toHaveBeenCalledTimes(1);
  expect(quantity.value).toBe('2');
  expect(container.textContent).toContain('The bill changed while rates were checked');
});

test('continuously changing prices stop after two automatic retries and keep the updated bill usable', async () => {
  api.checkout.mockRejectedValue(conflict);
  api.lookupExactProduct.mockResolvedValue({ barcode: 'COLGATE', sale_price: 90, mrp: 150 });
  await mount();
  await act(async () => Simulate.click(completeButton()));
  expect(api.checkout).toHaveBeenCalledTimes(3);
  expect(container.textContent).toContain('Rates updated again. Review the revised total');
  expect(completeButton().disabled).toBe(false);
});

test.each(['DRAFT','ABANDONED','SAVED'])('Clear Cart releases a confirmed %s cart without creating a sale',async status=>{api.abandonPendingCheckout.mockResolvedValue({status,invoice_no:'SAVED-123'});await mount();await act(async()=>Simulate.click([...container.querySelectorAll('button')].find(b=>b.textContent==='Clear Cart')));expect(api.abandonPendingCheckout).toHaveBeenCalledWith(1);expect(api.checkout).not.toHaveBeenCalled();expect(container.querySelector('tbody tr td:nth-child(7) input')).toBeNull();expect(container.textContent).toContain(status==='SAVED'?'already saved as SAVED-123':'Cart cleared.');});
test('Clear Cart retains the cart if the server cannot resolve the pending bill',async()=>{api.abandonPendingCheckout.mockRejectedValue(new Error('Server unavailable'));await mount();await act(async()=>Simulate.click([...container.querySelectorAll('button')].find(b=>b.textContent==='Clear Cart')));expect(container.querySelector('tbody tr td:nth-child(7) input')).not.toBeNull();expect(container.textContent).toContain('Server unavailable');expect(api.checkout).not.toHaveBeenCalled();});

test('Continue with Next Customer parks an unresolved bill before opening a fresh cart',async()=>{api.parkPendingCheckout.mockReturnValue({payload:{checkout_request_id:'OLD-123'}});api.parkedCheckouts.mockReturnValue([{server:'S',payload:{checkout_request_id:'OLD-123',grand_total:'100'},savedState:{customerName:'Customer A'}}]);await mount();await act(async()=>Simulate.click([...container.querySelectorAll('button')].find(b=>b.textContent==='Continue with Next Customer')));expect(api.parkPendingCheckout).toHaveBeenCalledWith(1);expect(api.checkout).not.toHaveBeenCalled();expect(container.querySelector('tbody tr td:nth-child(7) input')).toBeNull();expect(container.textContent).toContain('Pending Bills: 1');expect(container.textContent).toContain('Finish / Recover Original');});

test('recovering Customer A preserves the current Customer B cart',async()=>{api.parkedCheckouts.mockReturnValue([{server:'S',payload:{checkout_request_id:'CUSTOMER-A-123',grand_total:'100'},savedState:{customerName:'Customer A'}}]);api.resolveParkedCheckout.mockResolvedValue({status:'SAVED',invoice_no:'INVOICE-A'});await mount();await act(async()=>Simulate.click([...container.querySelectorAll('button')].find(b=>b.textContent==='Finish / Recover Original')));expect(api.resolveParkedCheckout).toHaveBeenCalledWith(1,'CUSTOMER-A-123',{cancelUnsaved:false});expect(container.querySelector('tbody tr td:nth-child(7) input')).not.toBeNull();expect(api.checkout).not.toHaveBeenCalled();expect(container.textContent).toContain('Reprint INVOICE-A');});

test('next-customer action stays in the compact secondary action group beside Clear Cart',async()=>{await mount();const next=[...container.querySelectorAll('button')].find(b=>b.textContent==='Continue with Next Customer');expect(next.classList.contains('primary-button')).toBe(false);expect(next.closest('.payment-panel')).not.toBeNull();expect(next.closest('.billing-cart-actions').nextElementSibling).toBeNull();expect(next.closest('.billing-cart-actions').textContent).toContain('Clear Cart');expect(container.querySelector('.billing-scanner-row').children[0].classList.contains('search-wrap')).toBe(true);});

const scannedProduct = { barcode: '8903105035736', product_name: 'Handwash', sale_price: 139, mrp: 139 };

test('Gift F closes the picker and sends all ten items with the unchanged sale total', async () => {
  const items = Array.from({ length: 10 }, (_, index) => `Offer item ${index + 1}`);
  api.fetchGiftOffers.mockResolvedValue({ 6: items });
  api.checkout.mockResolvedValue({ invoice_no: 'GIFT-INVOICE', gift_offer: { number: 6, items } });
  await mount();
  const button = text => [...container.querySelectorAll('button')].find(element => element.textContent === text);
  await act(async () => Simulate.click(button('Gifts')));
  expect(container.querySelector('[aria-label="Gift A"]').disabled).toBe(true);
  await act(async () => Simulate.click(container.querySelector('[aria-label="Gift F"]')));
  expect(container.querySelector('[aria-labelledby="shop-gift-title"]')).toBeNull();
  expect(button('Gift F selected')).toBeTruthy();
  await act(async () => Simulate.click(completeButton()));
  const [checkoutPayload] = api.checkout.mock.calls[0];
  expect(checkoutPayload.gift_offer).toEqual({ number: 6, items });
  expect(checkoutPayload.grand_total).toBe('100.00');
  expect(PrintableInvoice.mock.calls.map(([props]) => props.invoice).find(value => value.invoiceNo === 'GIFT-INVOICE').giftOffer)
    .toEqual({ number: 6, items });
});

test('checkout waits for an already received barcode lookup', async () => {
  let finishLookup;
  api.lookupExactProduct.mockImplementation(() => new Promise(resolve => { finishLookup = resolve; }));
  await mount();
  const scanner = container.querySelector('.billing-scanner-row input');
  await act(async () => Simulate.paste(scanner, { clipboardData: { getData: () => scannedProduct.barcode } }));
  await act(async () => jest.advanceTimersByTime(500));
  await act(async () => Simulate.click(completeButton()));
  expect(api.checkout).not.toHaveBeenCalled();
  expect(container.textContent).toContain('Wait for the scanned product');
  await act(async () => finishLookup(scannedProduct));
  expect(container.textContent).toContain('HANDWASH');
});

test('pasting a barcode after a typed 50* prefix preserves the quantity', async () => {
  api.lookupExactProduct.mockResolvedValue(scannedProduct);
  await mount({ cart: [] });
  const scanner = container.querySelector('.billing-scanner-row input');
  await act(async () => { scanner.value = '50*'; Simulate.change(scanner); });
  await act(async () => Simulate.paste(scanner, { clipboardData: { getData: () => scannedProduct.barcode } }));
  await act(async () => jest.advanceTimersByTime(500));
  expect(container.querySelector('tbody tr td:nth-child(7) input').value).toBe('50');
});

test('manual barcode entry waits for Enter and a second Enter during lookup adds only once', async () => {
  const pending = [];
  api.lookupExactProduct.mockImplementation(() => new Promise(resolve => pending.push(resolve)));
  await mount({ cart: [] });
  const scanner = container.querySelector('.billing-scanner-row input');
  await act(async () => { scanner.value = scannedProduct.barcode; Simulate.change(scanner); });
  await act(async () => jest.advanceTimersByTime(500));
  expect(api.lookupExactProduct).not.toHaveBeenCalled();
  await act(async () => Simulate.keyDown(scanner, { key: 'Enter' }));
  await act(async () => Simulate.keyDown(scanner, { key: 'Enter' }));
  await act(async () => pending.forEach(resolve => resolve(scannedProduct)));
  expect(container.querySelector('tbody tr td:nth-child(7) input').value).toBe('1');
});

test('a completed scan does not erase the next manual search while its lookup is pending', async () => {
  let finishLookup;
  api.lookupExactProduct.mockImplementation(() => new Promise(resolve => { finishLookup = resolve; }));
  await mount({ cart: [] });
  const scanner = container.querySelector('.billing-scanner-row input');
  await act(async () => Simulate.paste(scanner, { clipboardData: { getData: () => scannedProduct.barcode } }));
  await act(async () => jest.advanceTimersByTime(500));
  await act(async () => { scanner.value = 'soap'; Simulate.change(scanner); });
  await act(async () => finishLookup(scannedProduct));
  expect(scanner.value).toBe('soap');
});

test.each(['Enter', 'timer'])('a keyboard scanner preserves the 50* quantity through %s', async (finish) => {
  api.lookupExactProduct.mockResolvedValue(scannedProduct);
  await mount({ cart: [] });
  const scanner = container.querySelector('.billing-scanner-row input');
  await act(async () => {
    scanner.value = '50*';
    Simulate.change(scanner);
  });
  for (const key of scannedProduct.barcode) {
    await act(async () => Simulate.keyDown(scanner, { key }));
  }
  if (finish === 'Enter') await act(async () => Simulate.keyDown(scanner, { key: 'Enter' }));
  await act(async () => jest.advanceTimersByTime(500));
  expect(api.lookupExactProduct).toHaveBeenCalledWith(scannedProduct.barcode);
  expect(container.querySelector('tbody tr td:nth-child(7) input').value).toBe('50');
});

test('a scan followed by Enter before the timer adds once and a second scan still counts', async () => {
  api.lookupExactProduct.mockResolvedValue(scannedProduct);
  await mount({ cart: [] });
  const scanner = container.querySelector('.billing-scanner-row input');
  for (const quantity of ['1', '2']) {
    await act(async () => Simulate.paste(scanner, { clipboardData: { getData: () => scannedProduct.barcode } }));
    await act(async () => Simulate.keyDown(scanner, { key: 'Enter' }));
    await act(async () => jest.advanceTimersByTime(500));
    expect(container.querySelector('tbody tr td:nth-child(7) input').value).toBe(quantity);
  }
});

test('a scan lookup finishing after Clear Cart cannot add to the new bill', async () => {
  let finishLookup;
  api.lookupExactProduct.mockImplementation(() => new Promise(resolve => { finishLookup = resolve; }));
  api.abandonPendingCheckout.mockResolvedValue({ status: 'ABANDONED' });
  await mount();
  const scanner = container.querySelector('.billing-scanner-row input');
  await act(async () => Simulate.paste(scanner, { clipboardData: { getData: () => scannedProduct.barcode } }));
  await act(async () => jest.advanceTimersByTime(500));
  await act(async () => Simulate.click([...container.querySelectorAll('button')].find(button => button.textContent === 'Clear Cart')));
  await act(async () => finishLookup(scannedProduct));
  expect(container.querySelector('tbody tr td:nth-child(7) input')).toBeNull();
});
