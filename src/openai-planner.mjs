/**
 * Optional Responses API planner. It receives filtered offer facts and returns
 * an index. Keep the API key on the host running the agent.
 */
export function createOpenAIPlanner({ apiKey, model, request = fetch }) {
  if (!apiKey || !model) throw new TypeError('Supply an OpenAI API key and model.');
  return async ({ approval, offers }) => {
    const response = await request('https://api.openai.com/v1/responses', {
      method: 'POST',
      signal: AbortSignal.timeout(15000),
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        store: false,
        instructions: 'Choose one eligible offer. Prefer refundable offers, then lower total prices. Return its supplied index.',
        input: JSON.stringify({
          currency: approval.currency,
          offers: offers.map((offer, index) => ({ index, amountMinor: offer.amountMinor, refundable: offer.refundable })),
        }),
        text: { format: {
          type: 'json_schema',
          name: 'offer_choice',
          strict: true,
          schema: {
            type: 'object', properties: { index: { type: 'integer' } },
            required: ['index'], additionalProperties: false,
          },
        } },
      }),
    });
    if (!response.ok) throw new Error('The planning service returned an error.');
    const result = await response.json();
    if (result.status !== 'completed') throw new Error('Incomplete planner output.');
    const message = result.output?.find(item => item.type === 'message' && item.role === 'assistant');
    const output = message?.content?.find(item => item.type === 'output_text');
    if (typeof output?.text !== 'string') throw new Error('Missing planner output.');
    return JSON.parse(output.text).index;
  };
}
