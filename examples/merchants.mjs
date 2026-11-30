const itemKey = 'design-conf-am-session';
const expiresAt = '2099-01-01T00:00:00.000Z';

export function simulatedMerchants(outcome, commands = []) {
  const adapter = (merchantId, amountMinor) => {
    const offer = { quoteId: merchantId + '-offer', itemKey, quantity: 1, currency: 'GBP', amountMinor, refundable: true, expiresAt };
    const receipts = new Map();
    return {
      async search() { return [offer]; },
      async submit({ attemptId }) {
        commands.push({ action: 'submit', merchantId, attemptId });
        if (receipts.has(attemptId)) throw new Error('Duplicate submission.');
        const failed = merchantId === 'seller-a' && outcome === 'failed';
        const receipt = {
          attemptId, quoteId: offer.quoteId, evidenceRef: merchantId + '-receipt',
          merchant: failed ? 'no_booking_final' : 'confirmed',
          payment: failed ? 'no_charge_final' : 'committed',
        };
        receipts.set(attemptId, receipt);
        if (merchantId === 'seller-a') throw new Error('Simulated lost checkout response.');
        return receipt;
      },
      async lookup({ attemptId }) {
        commands.push({ action: 'lookup', merchantId, attemptId });
        return receipts.get(attemptId);
      },
    };
  };
  return [['seller-a', adapter('seller-a', 6800)], ['seller-b', adapter('seller-b', 7200)]];
}

export const demoApproval = {
  purchaseId: 'conference-ticket', itemKey, currency: 'GBP',
  maxAmountMinor: 8000, refundableOnly: true, expiresAt, merchantIds: ['seller-a', 'seller-b'],
};
