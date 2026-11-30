import { createPurchaseAgent } from '../src/agent.mjs';
import { createOpenAIPlanner } from '../src/openai-planner.mjs';
import { demoApproval, simulatedMerchants } from './merchants.mjs';

const useModel = process.argv.includes('--model');
const chooseOffer = useModel
  ? createOpenAIPlanner({ apiKey: process.env.OPENAI_API_KEY, model: process.env.OPENAI_MODEL })
  : undefined;

for (const outcome of ['confirmed', 'failed']) {
  const calls = [];
  const agent = createPurchaseAgent({ merchants: simulatedMerchants(outcome, calls), chooseOffer });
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
