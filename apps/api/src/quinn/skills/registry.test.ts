/**
 * The registry's tool definitions. No database.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';
import { jsonSchemaFor } from './json-schema.ts';
import { runSkill, SKILLS, skillsFor, toolsFor } from './registry.ts';

/**
 * The API rejects a request whose strict tools have more than 16 parameters with
 * a union type (a nullable field counts). Found by the first real call in the 1.8
 * cost test: 17 failed every question with a 400.
 */
const STRICT_UNION_LIMIT = 16;
function unionParams(schema: unknown): number {
  if (!schema || typeof schema !== 'object') return 0;
  const o = schema as Record<string, unknown>;
  let n = Array.isArray(o['type']) || Array.isArray(o['anyOf']) ? 1 : 0;
  for (const v of Object.values(o)) {
    if (Array.isArray(v)) for (const x of v) n += unionParams(x);
    else if (v && typeof v === 'object') n += unionParams(v);
  }
  return n;
}

describe('quinn skill registry', () => {
  it('stays under the API limit on union-typed parameters in strict tools', () => {
    for (const role of ['owner', 'dispatcher', 'accountant'] as const) {
      for (const plan of ['carrier', 'fleet'] as const) {
        const tools = toolsFor(role, plan);
        const unions = tools.reduce((n, t) => n + unionParams(t.input_schema['properties']), 0);
        assert.ok(unions <= STRICT_UNION_LIMIT, `${role}/${plan}: ${unions} union parameters, limit ${STRICT_UNION_LIMIT}`);
      }
    }
  });

  it('registers the fourteen Phase 1 read skills, sorted by name', () => {
    const names = SKILLS.map((s) => s.name);
    assert.deepEqual(names, [
      'broker_check',
      'detention_now',
      'get_load',
      'insights_summary',
      'invoice_charges',
      'list_documents',
      'list_drivers',
      'list_invoices',
      'list_loads',
      'load_margin',
      'payment_performance',
      'payments_received',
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
    assert.equal(toolsFor('owner', 'carrier').length, 14);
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
