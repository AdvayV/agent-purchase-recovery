import { randomUUID } from 'node:crypto';
import { openStore } from './store.mjs';

const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/.test(value);
const money = value => Number.isSafeInteger(value) && value > 0;
const time = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const merchantStates = ['unknown', 'confirmed', 'no_booking_final'];
const paymentStates = ['unknown', 'committed', 'no_charge_final'];

function productsMatch(approval, offer) {
  return offer.itemKey === approval.itemKey && offer.quantity === 1
    && offer.currency === approval.currency && money(offer.amountMinor)
    && offer.amountMinor <= approval.maxAmountMinor && typeof offer.refundable === 'boolean'
    && (!approval.refundableOnly || offer.refundable);
}

function stableFacts(attempt, receipt) {
  if (!receipt || receipt.attemptId !== attempt.attemptId || receipt.quoteId !== attempt.offer.quoteId
    || !merchantStates.includes(receipt.merchant) || !paymentStates.includes(receipt.payment)
    || !id(receipt.evidenceRef)) return null;

  // A status lookup may lag behind an earlier receipt. Retain evidence already known.
  const conflicted = (previous, next) => previous !== 'unknown' && next !== 'unknown' && previous !== next;
  return {
    merchant: receipt.merchant === 'unknown' ? attempt.merchant : receipt.merchant,
    payment: receipt.payment === 'unknown' ? attempt.payment : receipt.payment,
    evidenceRef: receipt.evidenceRef,
    merchantObserved: receipt.merchant,
    paymentObserved: receipt.payment,
    conflict: conflicted(attempt.merchant, receipt.merchant) || conflicted(attempt.payment, receipt.payment),
  };
}

function nextAction(attempt) {
  if (attempt.merchant === 'confirmed' && attempt.payment === 'committed') return 'completed';
  if (attempt.merchant === 'no_booking_final' && attempt.payment === 'no_charge_final') return 'replacement_ready';
  if (attempt.merchant === 'no_booking_final' && attempt.payment === 'committed') return 'review_required';
  if (attempt.merchant === 'confirmed' && attempt.payment === 'no_charge_final') return 'review_required';
  return 'checking_original';
}

/**
 * The trusted host supplies approvals and registers merchants. The planner only
 * ranks eligible offers. Each run performs at most one submit or status lookup.
 */
export function createPurchaseAgent({ filename = ':memory:', merchants, chooseOffer, clock = () => new Date() }) {
  const registry = new Map(merchants);
  for (const [merchantId, adapter] of registry) {
    if (!id(merchantId) || !['search', 'submit', 'lookup'].every(method => typeof adapter?.[method] === 'function')) {
      throw new TypeError('Invalid merchant adapter.');
    }
  }
  const store = openStore(filename);
  const event = (type, details = {}) => ({ type, at: clock().toISOString(), ...details });
  const current = purchaseId => store.load(purchaseId).state;

  function approve({ purchaseId, itemKey, maxAmountMinor, currency, refundableOnly, expiresAt, merchantIds }) {
    if (!id(purchaseId) || !id(itemKey) || !money(maxAmountMinor) || typeof currency !== 'string'
      || !/^[A-Z]{3}$/.test(currency) || typeof refundableOnly !== 'boolean'
      || !time(expiresAt) || Date.parse(expiresAt) <= +clock()
      || !Array.isArray(merchantIds) || !merchantIds.length
      || !merchantIds.every(merchantId => registry.has(merchantId))) {
      throw new TypeError('Invalid purchase approval.');
    }
    const approval = { itemKey, maxAmountMinor, currency, refundableOnly, expiresAt, merchantIds: [...new Set(merchantIds)] };
    store.create(purchaseId, { status: 'approved', approval, attempts: [] }, event('purchase.approved', { approval }));
  }

  async function recordEvidence(purchaseId, attemptId, receipt, source) {
    // On revision conflicts, merge new evidence against the latest committed facts.
    for (;;) {
      const record = store.load(purchaseId);
      const { state } = record;
      const last = state.attempts.at(-1);
      if (last?.attemptId !== attemptId || state.status !== 'checking_original') return state;
      const facts = stableFacts(last, receipt);
      if (!facts) {
        const type = receipt ? 'evidence.rejected' : 'evidence.unavailable';
        if (store.save(record, state, event(type, { source, attemptId }))) return state;
        continue;
      }
      const attempt = facts.conflict ? last : { ...last, merchant: facts.merchant, payment: facts.payment };
      const status = facts.conflict ? 'review_required' : nextAction(attempt);
      const next = { ...state, status, attempts: [...state.attempts.slice(0, -1), attempt] };
      if (store.save(record, next, event('evidence.observed', {
        source, attemptId, evidenceRef: facts.evidenceRef, merchant: facts.merchantObserved,
        payment: facts.paymentObserved, conflict: facts.conflict, decision: status,
      }))) return next;
    }
  }

  async function requestEvidence(adapter, method, purchaseId, attempt) {
    let receipt;
    try {
      receipt = await adapter?.[method]({
        purchaseId, attemptId: attempt.attemptId, offer: structuredClone(attempt.offer),
      });
    } catch {
      // A transport failure carries no proof about the booking or payment.
    }
    return recordEvidence(purchaseId, attempt.attemptId, receipt, method);
  }

  async function run(purchaseId) {
    const record = store.load(purchaseId);
    const { state } = record;
    if (['completed', 'review_required', 'expired'].includes(state.status)) return state;
    if (state.status === 'checking_original') {
      const attempt = state.attempts.at(-1);
      return requestEvidence(registry.get(attempt.offer.merchantId), 'lookup', purchaseId, attempt);
    }

    const { approval } = state;
    function expire() {
      const next = { ...state, status: 'expired' };
      return store.save(record, next, event('purchase.expired')) ? next : current(purchaseId);
    }
    if (+clock() >= Date.parse(approval.expiresAt)) return expire();

    const tried = new Set(state.attempts.map(attempt => attempt.offer.merchantId));
    const found = await Promise.allSettled(approval.merchantIds.filter(merchantId => !tried.has(merchantId))
      .map(async merchantId => {
        const offers = await registry.get(merchantId)?.search({ itemKey: approval.itemKey });
        return (Array.isArray(offers) ? offers : []).slice(0, 25).filter(offer =>
          offer && id(offer.quoteId) && time(offer.expiresAt) && productsMatch(approval, offer))
          .map(({ quoteId, itemKey, quantity, currency, amountMinor, refundable, expiresAt }) => ({
            merchantId, quoteId, itemKey, quantity, currency, amountMinor, refundable, expiresAt,
          }));
      }));
    const offers = found.flatMap(result => result.status === 'fulfilled' ? result.value : [])
      .filter(offer => +clock() < Date.parse(offer.expiresAt))
      .sort((a, b) => a.amountMinor - b.amountMinor || a.merchantId.localeCompare(b.merchantId)
        || a.quoteId.localeCompare(b.quoteId));
    if (+clock() >= Date.parse(approval.expiresAt)) return expire();
    if (!offers.length) {
      const next = { ...state, status: 'no_eligible_offer' };
      return store.save(record, next, event('offer.unavailable')) ? next : current(purchaseId);
    }

    let index = 0;
    let planner = 'lowest_price';
    if (chooseOffer) {
      try {
        const proposed = await chooseOffer(structuredClone({ approval, offers }));
        if (!Number.isInteger(proposed) || !offers[proposed]) throw new Error('Invalid offer index.');
        index = proposed;
        planner = 'model';
      } catch {
        planner = 'lowest_price_after_planner_error';
      }
    }
    if (+clock() >= Date.parse(approval.expiresAt)) return expire();
    const offer = offers[index];
    if (+clock() >= Date.parse(offer.expiresAt)) {
      return store.save(record, state, event('offer.expired', { merchantId: offer.merchantId, quoteId: offer.quoteId }))
        ? state : current(purchaseId);
    }

    const attempt = { attemptId: randomUUID(), offer, merchant: 'unknown', payment: 'unknown' };
    const next = { ...state, status: 'checking_original', attempts: [...state.attempts, attempt] };
    // Persist before sending. Another worker using the same database cannot
    // submit a second checkout for this purchase.
    if (!store.save(record, next, event('checkout.reserved', { ...attempt, planner }))) return current(purchaseId);
    return requestEvidence(registry.get(offer.merchantId), 'submit', purchaseId, attempt);
  }

  return { approve, run, status: current, timeline: store.timeline, close: store.close };
}
