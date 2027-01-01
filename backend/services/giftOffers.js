function normalizeGiftOffers(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid gift offers.');
  const offers = {};
  for (const [number, items] of Object.entries(input)) {
    if (!/^[1-9]$/.test(number) || !Array.isArray(items) || items.length > 10
      || items.some(item => typeof item !== 'string' || item.trim().length > 160 || /[\r\n]/.test(item))) {
      throw new Error('Gift numbers must be 1–9, with up to 10 items of 160 characters each.');
    }
    offers[number] = items.map(item => item.trim()).filter(Boolean);
  }
  return offers;
}

function readGiftOffers(value) {
  try { return normalizeGiftOffers(JSON.parse(value || '{}')); }
  catch { return {}; }
}

module.exports = { normalizeGiftOffers, readGiftOffers };
