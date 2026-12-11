/**
 * Pricing and routing. No database, no API.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { costMicros, costOfCall, creditsForCost, PRICES, unpricedRoutableModels } from './pricing.ts';
import { ENTRY_POINTS, routableModels, routeFor } from './router.ts';

describe('quinn pricing', () => {
  it('has a price for every model the router can pick', () => {
    assert.deepEqual(unpricedRoutableModels(), []);
    for (const model of routableModels()) assert.ok(PRICES[model], `${model} has no price`);
  });

  it('applies the formula: input, cache write at 1.25x, cache read at the model multiplier, output', () => {
    // Sonnet 5.5: $2 in, $10 out, cache read 0.05x.
    // 1,000 in = 2,000 micros; 3,000 cache read = 300; 1,000 cache write = 2,500; 500 out = 5,000.
    assert.equal(costMicros('claude-sonnet-5-5', { input: 1000, cacheRead: 3000, cacheWrite: 1000, output: 500 }), 9800);
  });

  it('uses Haiku 5.5 long-prompt prices past 100K prompt tokens', () => {
    assert.equal(costMicros('claude-haiku-5-5', { input: 100_000, cacheRead: 0, cacheWrite: 0, output: 0 }), 10_000);
    assert.equal(costMicros('claude-haiku-5-5', { input: 100_001, cacheRead: 0, cacheWrite: 0, output: 0 }), 50_001);
  });

  it('turns cost into credits: at least 1, rounded up', () => {
    assert.equal(creditsForCost(0), 1);
    assert.equal(creditsForCost(1), 1);
    assert.equal(creditsForCost(10_000), 1);
    assert.equal(creditsForCost(10_001), 2);
    assert.equal(creditsForCost(254_000), 26);
  });

  it('prices each fallback attempt at its own model', () => {
    const cost = costOfCall('claude-opus-4-8', {
      input_tokens: 2000,
      output_tokens: 600,
      iterations: [
        { type: 'message', model: 'claude-opus-5-5', input_tokens: 1000, output_tokens: 100 },
        { type: 'fallback_message', model: 'claude-opus-4-8', input_tokens: 1000, output_tokens: 500 },
      ],
    });
    // Opus 5.5: 4,000 + 2,000. Opus 4.8: 5,000 + 12,500.
    assert.equal(cost.costMicros, 23_500);
    assert.deepEqual(cost.unpricedModels, []);
  });

  it('charges an unknown model at the top rate and says so', () => {
    const cost = costOfCall('claude-mystery-9', { input_tokens: 1000, output_tokens: 0 });
    assert.deepEqual(cost.unpricedModels, ['claude-mystery-9']);
    assert.ok(cost.costMicros >= costMicros('claude-opus-5-5', { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 }));
  });
});

describe('quinn router', () => {
  it('routes by entry point to the exact model IDs', () => {
    assert.equal(routeFor('chat').model, 'claude-sonnet-5-5');
    assert.equal(routeFor('lookup').model, 'claude-haiku-5-5');
    assert.equal(routeFor('dispatch').model, 'claude-opus-5-5');
  });

  it('holds 5 / 25 / 100 by model, and only Sonnet and Opus get the server fallback', () => {
    for (const e of ENTRY_POINTS) {
      const r = routeFor(e);
      const hold = { 'claude-haiku-5-5': 5, 'claude-sonnet-5-5': 25, 'claude-opus-5-5': 100 }[r.model];
      assert.equal(r.holdCredits, hold);
      assert.equal(r.serverFallback, r.model !== 'claude-haiku-5-5');
    }
  });

  it('sets effort explicitly: Sonnet low for chat, medium for drafts; Opus medium; Haiku low', () => {
    assert.equal(routeFor('chat').effort, 'low');
    assert.equal(routeFor('draft').effort, 'medium');
    assert.equal(routeFor('month_end_review').effort, 'medium');
    assert.equal(routeFor('summary').effort, 'low');
  });
});
