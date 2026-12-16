import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { Simulate } from 'react-dom/test-utils';
import LocalAccountsView from './LocalAccountsView';
import { deleteLocalLedger, fetchLocalAccounts, saveLocalAccountEntry } from '../api/client';

jest.mock('../api/client', () => ({ deleteLocalLedger: jest.fn(), fetchLocalAccounts: jest.fn(), saveLocalAccountEntry: jest.fn() }));
jest.mock('xlsx', () => ({}));
jest.mock('jspdf', () => ({ jsPDF: jest.fn() }));
jest.mock('jspdf-autotable', () => jest.fn());

test('switching scopes clears the previous entry in both directions and preserves dates', async () => {
  global.IS_REACT_ACT_ENVIRONMENT = true;
  fetchLocalAccounts.mockResolvedValue({ rows: [], ledgers: [] });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<LocalAccountsView />));
    const dates = () => [...container.querySelectorAll('input[type="date"]')].map(input => input.value);
    const originalDates = dates();
    for (const label of ['Non-Local', 'Local']) {
      await act(async () => {
        Simulate.change(container.querySelector('#local-account-name-input'), { target: { value: 'OLD ACCOUNT' } });
        Simulate.change(container.querySelector('#local-entry-details'), { target: { value: 'Old details' } });
      });
      await act(async () => Simulate.click([...container.querySelectorAll('.local-scope-tabs button')].find(button => button.textContent === label)));
      expect(container.querySelector('#local-account-name-input').value).toBe('');
      expect(container.querySelector('#local-entry-details').value).toBe('');
      expect(dates()).toEqual(originalDates);
      expect(container.querySelector('.local-entry-grid button').textContent).toBe('Add Entry');
    }
  } finally {
    await act(async () => root.unmount());
    container.remove();
    delete global.IS_REACT_ACT_ENVIRONMENT;
  }
});

test('deletes the confirmed Non-Local ledger through the in-app dialog', async () => {
  global.IS_REACT_ACT_ENVIRONMENT = true;
  fetchLocalAccounts.mockImplementation(async ({ scope }) => ({
    rows: [],
    ledgers: scope === 'NON_LOCAL' ? [{ name: '320', entries: 1 }] : [],
  }));
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<LocalAccountsView />));
    const dialog = container.querySelector('dialog[aria-labelledby="local-ledger-delete-title"]');
    dialog.showModal = () => dialog.setAttribute('open', '');
    dialog.close = () => dialog.removeAttribute('open');
    await act(async () => Simulate.click(container.querySelector('.local-scope-tabs button:last-child')));
    await act(async () => Simulate.click(container.querySelector('.local-ledger-name-scroll button:last-child')));
    await act(async () => Simulate.click(container.querySelector('.local-date-filter .local-ledger-delete-button')));
    expect(dialog.hasAttribute('open')).toBe(true);

    await act(async () => {
      Simulate.change(dialog.querySelector('input'), { target: { value: '321' } });
    });
    await act(async () => Simulate.submit(dialog.querySelector('form')));
    expect(deleteLocalLedger).not.toHaveBeenCalled();
    expect(dialog.querySelector('[role="alert"]').textContent).toBe('Ledger name did not match.');

    deleteLocalLedger.mockRejectedValueOnce({ response: { data: { error: 'Server error' } } });
    await act(async () => {
      Simulate.change(dialog.querySelector('input'), { target: { value: '320' } });
    });
    await act(async () => Simulate.submit(dialog.querySelector('form')));
    expect(deleteLocalLedger).toHaveBeenCalledWith({ account_scope: 'NON_LOCAL', account_name: '320' });
    expect(dialog.hasAttribute('open')).toBe(true);
    expect(dialog.querySelector('[role="alert"]').textContent).toBe('Server error');

    deleteLocalLedger.mockResolvedValueOnce({ deleted_entries: 1, deleted_diary_records: 0 });
    fetchLocalAccounts.mockResolvedValueOnce({ rows: [], ledgers: [] });
    await act(async () => Simulate.submit(dialog.querySelector('form')));
    expect(dialog.hasAttribute('open')).toBe(false);
    expect(container.querySelector('.local-ledger-name-scroll').textContent).toBe('Day Book (All)');
    expect(container.querySelector('.form-success').textContent).toContain('320 ledger deleted');
  } finally {
    await act(async () => root.unmount());
    container.remove();
    delete global.IS_REACT_ACT_ENVIRONMENT;
  }
});

test('duplicate warning can cancel the posting or confirm a single retry', async () => {
  global.IS_REACT_ACT_ENVIRONMENT = true;
  fetchLocalAccounts.mockResolvedValue({ rows: [], ledgers: [] });
  saveLocalAccountEntry.mockRejectedValueOnce({ response: { status: 409, data: { code: 'DUPLICATE_LOCAL_POSTING' } } });
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  try {
    await act(async () => root.render(<LocalAccountsView />));
    const dialog = container.querySelector('dialog[aria-labelledby="local-duplicate-title"]');
    dialog.showModal = () => dialog.setAttribute('open', '');
    const form = container.querySelector('.local-entry-grid');
    const name = form.querySelector('#local-account-name-input');
    const details = form.querySelector('#local-entry-details');
    const credit = form.querySelector('input[type="number"][data-submit-on-enter]:last-child');
    await act(async () => {
      Simulate.change(name, { target: { value: 'Supplier' } });
      Simulate.change(details, { target: { value: 'Bill 23' } });
      Simulate.change(credit, { target: { value: '100' } });
    });
    await act(async () => Simulate.submit(form));
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector('button').textContent).toBe('Cancel');
    // jsdom does not implement the native method="dialog" submission.
    await act(async () => {
      dialog.removeAttribute('open');
      dialog.dispatchEvent(new Event('close'));
    });
    expect(name.value).toBe('SUPPLIER');
    expect(details.value).toBe('');
    expect(credit.value).toBe('');
    expect(document.activeElement).toBe(details);

    saveLocalAccountEntry.mockRejectedValueOnce({response:{status:409,data:{code:'DUPLICATE_LOCAL_POSTING'}}});
    saveLocalAccountEntry.mockResolvedValueOnce({});
    await act(async () => {
      Simulate.change(details, {target:{value:'Bill 24'}});
      Simulate.change(credit, {target:{value:'200'}});
    });
    await act(async () => Simulate.submit(form));
    expect(dialog.querySelector('button[value="continue"]').textContent).toBe('Continue');
    await act(async () => {
      dialog.returnValue='continue';
      dialog.removeAttribute('open');
      dialog.dispatchEvent(new Event('close'));
      dialog.dispatchEvent(new Event('close'));
    });
    expect(saveLocalAccountEntry.mock.calls.filter(([payload]) => payload.allow_duplicate)).toEqual([
      [expect.objectContaining({details:'BILL 24',account_name:'SUPPLIER',allow_duplicate:true}),null],
    ]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    delete global.IS_REACT_ACT_ENVIRONMENT;
  }
});
