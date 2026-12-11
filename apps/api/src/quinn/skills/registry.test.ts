/**
 * The registry's tool definitions. No database.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';
import { jsonSchemaFor } from './json-schema.ts';
import { runSkill, SKILLS, skillsFor, toolsFor } from './registry.ts';

describe('quinn skill registry', () => {
  it('registers the ten Phase 1 read skills, sorted by name', () => {
    const names = SKILLS.map((s) => s.name);
    assert.deepEqual(names, [
      'broker_check',
      'get_load',
      'insights_summary',
      'list_documents',
      'list_invoices',
      'list_loads',
      'load_margin',
      'payment_performance',
      'receivables_aging',
      'revenue_by',
    ]);
    assert.ok(SKILLS.every((s) => s.mode === 'read'));
  });

  it('makes every tool strict, closed and fully required', () => {
    for (const tool of toolsFor('owner', 'fleet')) {
      assert.equal(tool.strict, true, tool.name);
      assert.equal(tool.input_schema.additionalProperties, false, tool.name);
      assert.deepEqual(
        [...(tool.input_schema.required ?? [])].sort(),
        Object.keys(tool.input_schema.properties ?? {}).sort(),
        `${tool.name}: every property required`,
      );
    }
  });

  it('never takes an org id as input', () => {
    for (const tool of toolsFor('owner', 'fleet')) {
      const keys = JSON.stringify(tool.input_schema).toLowerCase();
      assert.ok(!keys.includes('org'), `${tool.name} mentions an org in its input`);
    }
  });

  it('gives a driver no tools in Phase 1', () => {
    assert.deepEqual(skillsFor('driver', 'fleet'), []);
    assert.equal(toolsFor('owner', 'carrier').length, 10);
  });

  it('turns nullable fields into anyOf null, and refuses optional ones', () => {
    assert.deepEqual(jsonSchemaFor(z.number().int().nullable().describe('n')), {
      anyOf: [{ type: 'integer' }, { type: 'null' }],
      description: 'n',
    });
    assert.throws(() => jsonSchemaFor(z.object({ a: z.string().optional() })), /nullable/);
  });

  it('answers an unknown tool with an error result, not an exception', async () => {
    const result = await runSkill('drop_tables', { scope: {} as never, role: 'owner', plan: 'fleet' }, {});
    assert.deepEqual(result.ok, false);
  });
});
