import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPurchaseAgent } from '../src/agent.mjs';
import { createOpenAIPlanner } from '../src/openai-planner.mjs';
import { demoApproval, simulatedMerchants } from '../examples/merchants.mjs';

const purchaseId = demoApproval.purchaseId;

function setup(t, outcome, options = {}) {
  const commands = [];
  const merchants = simulatedMerchants(outcome, commands);
  const agent = createPurchaseAgent({ merchants, ...options });
  t.after(() => agent.close());
  agent.approve(demoApproval);
  return { agent, commands };
}

test('a lost response followed by confirmation never triggers a replacement', async t => {
  const { agent, commands } = setup(t, 'confirmed');
  const pending = await agent.run(purchaseId);
  assert.equal(pending.status, 'checking_original');
  assert.equal((await agent.run(purchaseId)).status, 'completed');
  assert.equal((await agent.run(purchaseId)).status, 'completed');
  assert.deepEqual(commands.map(item => [item.action, item.merchantId]),
    [['submit', 'seller-a'], ['lookup', 'seller-a']]);
  assert.equal(commands[1].attemptId, pending.attempts[0].attemptId);
  assert.equal(agent.timeline(purchaseId).at(-1).decision, 'completed');
});

test('verified no booking and no charge permits exactly one replacement', async t => {
  const { agent, commands } = setup(t, 'failed');
  assert.equal((await agent.run(purchaseId)).status, 'checking_original');
  assert.equal((await agent.run(purchaseId)).status, 'replacement_ready');
  const result = await agent.run(purchaseId);
  assert.equal(result.status, 'completed');
  assert.equal(result.attempts.length, 2);
  assert.deepEqual(commands.filter(item => item.action === 'submit').map(item => item.merchantId), ['seller-a', 'seller-b']);
});

test('an attempt survives a restart while a separate runner sees the same record', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'purchase-recovery-'));
  const filename = join(dir, 'agent.sqlite');
  const calls = [];
  // The same external simulator outlives the agent and its database handles.
  const merchants = simulatedMerchants('confirmed', calls);
  const a = createPurchaseAgent({ filename, merchants });
  const b = createPurchaseAgent({ filename, merchants });
  try {
    a.approve(demoApproval);
    const [first, second] = await Promise.all([a.run(purchaseId), b.run(purchaseId)]);
    assert.equal(first.attempts[0].attemptId, second.attempts[0].attemptId);
  } finally {
    a.close();
    b.close();
  }
  const resumed = createPurchaseAgent({ filename, merchants });
  try {
    assert.equal((await resumed.run(purchaseId)).status, 'completed');
    assert.equal(calls.filter(call => call.action === 'submit').length, 1);
  } finally {
    resumed.close();
    // The directory was allocated exclusively by mkdtempSync in this test.
    rmSync(filename, { force: true });
    rmSync(filename + '-wal', { force: true });
    rmSync(filename + '-shm', { force: true });
    rmdirSync(dir);
  }
});

test('unverified negative evidence cannot release the purchase', async t => {
  const commands = [];
  const merchants = simulatedMerchants('failed', commands);
  const adapter = merchants[0][1];
  adapter.lookup = async ({ attemptId, offer }) => ({
    attemptId, quoteId: offer.quoteId + '-wrong', evidenceRef: 'wrong-receipt',
    merchant: 'no_booking_final', payment: 'no_charge_final',
  });
  const { agent } = setup(t, 'failed', { merchants });
  await agent.run(purchaseId);
  assert.equal((await agent.run(purchaseId)).status, 'checking_original');
  assert.equal(agent.timeline(purchaseId).at(-1).type, 'evidence.rejected');
  assert.equal(commands.length, 1);
});

test('a charge without an active booking requires review', async t => {
  const merchants = simulatedMerchants('confirmed');
  merchants[0][1].lookup = async ({ attemptId, offer }) => ({
    attemptId, quoteId: offer.quoteId, evidenceRef: 'mismatch',
    merchant: 'no_booking_final', payment: 'committed',
  });
  const { agent } = setup(t, 'confirmed', { merchants });
  await agent.run(purchaseId);
  assert.equal((await agent.run(purchaseId)).status, 'review_required');
  assert.equal((await agent.run(purchaseId)).attempts.length, 1);
});

test('the planner sees only eligible offers and invalid output uses the ranked fallback', async t => {
  const merchants = simulatedMerchants('confirmed');
  const originalSearch = merchants[0][1].search;
  merchants[0][1].search = async () => {
    const [offer] = await originalSearch();
    return [offer, { ...offer, quoteId: 'invalid-terms', refundable: false }];
  };
  let seen;
  const { agent } = setup(t, 'confirmed', {
    merchants, async chooseOffer({ offers }) {
      seen = offers.map(offer => offer.quoteId);
      offers[0].amountMinor = 1;
      return 999;
    },
  });
  const state = await agent.run(purchaseId);
  assert.deepEqual(seen, ['seller-a-offer', 'seller-b-offer']);
  assert.equal(state.attempts[0].offer.amountMinor, 6800);
  assert.equal(agent.timeline(purchaseId).find(event => event.type === 'checkout.reserved').planner,
    'lowest_price_after_planner_error');
});

test('a delayed planner cannot dispatch after the approval expires', async t => {
  let now = new Date('2026-11-30T12:00:00Z');
  const calls = [];
  const agent = createPurchaseAgent({
    merchants: simulatedMerchants('confirmed', calls), clock: () => now,
    async chooseOffer() {
      now = new Date('2026-12-01T00:00:00Z');
      return 0;
    },
  });
  t.after(() => agent.close());
  agent.approve({ ...demoApproval, expiresAt: '2026-11-30T12:01:00Z' });
  assert.equal((await agent.run(purchaseId)).status, 'expired');
  assert.equal(calls.length, 0);
});

test('the hosted planner requests structured output and reads the assistant result', async () => {
  const planner = createOpenAIPlanner({
    model: 'fixture-model', apiKey: 'fixture',
    request: async (url, options) => {
      assert.equal(url, 'https://api.openai.com/v1/responses');
      const body = JSON.parse(options.body);
      assert.equal(body.text.format.strict, true);
      assert.equal(body.store, false);
      assert.deepEqual(JSON.parse(body.input).offers, [{ index: 0, amountMinor: 100, refundable: true }]);
      return new Response(JSON.stringify({
        status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '{"index":0}' }] }],
      }));
    },
  });
  assert.equal(await planner({
    approval: demoApproval, offers: [{ amountMinor: 100, refundable: true, quoteId: 'internal-quote' }],
  }), 0);
});
