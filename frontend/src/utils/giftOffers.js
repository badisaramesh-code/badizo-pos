export const GIFT_OFFER_LABELS = 'ABCDEFGHI';

export function giftOfferLabel(number) {
  return GIFT_OFFER_LABELS[Number(number) - 1];
}
