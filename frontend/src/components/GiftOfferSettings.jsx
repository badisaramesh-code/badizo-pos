import React, { useState } from 'react';
import { fetchGiftOffers, saveGiftOffers } from '../api/client';
import { giftOfferLabel } from '../utils/giftOffers';

export default function GiftOfferSettings() {
  const [offers, setOffers] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  async function load() {
    setBusy(true);
    setMessage('');
    try {
      const saved = await fetchGiftOffers();
      setOffers(Object.fromEntries(Object.entries(saved).map(([number, items]) => [number, items.join('\n')])));
    } catch (error) {
      setMessage(error.response?.data?.error || 'Unable to load gift offers.');
    } finally {
      setBusy(false);
    }
  }

  async function save(event) {
    event.preventDefault();
    setBusy(true);
    setMessage('');
    try {
      const payload = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [
        i + 1, (offers[i + 1] || '').split(/\r?\n/).map(item => item.trim()).filter(Boolean)
      ]));
      await saveGiftOffers(payload);
      setMessage('Gift offers saved.');
    } catch (error) {
      setMessage(error.response?.data?.error || 'Unable to save gift offers.');
    } finally {
      setBusy(false);
    }
  }

  return <section className="panel">
    <div className="panel-header green"><h2 className="panel-title">Offers</h2></div>
    <div className="panel-body">
      {offers === null
        ? <button type="button" className="secondary-button" onClick={load} disabled={busy}>Configure gifts A–I</button>
        : <form className="form-stack" onSubmit={save}>
          <p>Enter up to 10 gifts per offer, one per line with its quantity and unit. Leave an offer blank to disable it.</p>
          <div className="shop-gift-settings-grid">
            {Array.from({ length: 9 }, (_, i) => (
              <label key={i + 1}>Gift {giftOfferLabel(i + 1)}
                <textarea className="field" rows={4} value={offers[i + 1] || ''} disabled={busy}
                  onChange={event => setOffers({ ...offers, [i + 1]: event.target.value })} />
              </label>
            ))}
          </div>
          <button type="submit" className="primary-button" disabled={busy}>Save Gift Offers</button>
        </form>}
      {message && <p role="status">{message}</p>}
    </div>
  </section>;
}
