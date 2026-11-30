import { createPurchaseAgent } from '../src/agent.mjs';
import { demoApproval, simulatedMerchants } from './merchants.mjs';

for (const outcome of ['confirmed', 'failed']) {
  const calls = [];
  const agent = createPurchaseAgent({ merchants: simulatedMerchants(outcome, calls) });
  try {
    agent.approve(demoApproval);
    const stages = [];
    for (let step = 0; step < 3; step++) {
      stages.push((await agent.run(demoApproval.purchaseId)).status);
    }
    console.log(JSON.stringify({
      originalSellerOutcome: outcome,
      stages,
      calls: calls.map(({ action, merchantId }) => action + ' ' + merchantId),
      audit: agent.timeline(demoApproval.purchaseId).map(({ type, decision, planner, evidenceRef }) =>
        ({ type, decision, planner, evidenceRef })),
    }, null, 2));
  } finally {
    agent.close();
  }
}
