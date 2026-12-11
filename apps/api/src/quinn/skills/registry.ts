/**
 * The skill registry. QUINN_BUILD_PLAN.md 1.2.
 *
 * To add a skill: write `quinn/skills/<name>.ts` (see `types.ts`), import it
 * here and add it to `SKILLS`. `registry.test.ts` checks every skill's schema
 * converts, its name matches its file, and the list stays sorted by name.
 *
 * Two entry points for `loop.ts`:
 *   - `toolsFor(role, plan)`  the `tools` array for a request: strict, sorted by
 *     name so the cached prefix is identical from call to call.
 *   - `runSkill(name, ctx, input)`  executes one tool call. Re-checks role and
 *     plan (never trust that the model only calls tools it was given),
 *     validates the input with zod, and turns every failure into a result the
 *     model can read instead of an exception.
 */

import type Anthropic from '@anthropic-ai/sdk';
import type { Scope } from '@haulq/db';
import { jsonSchemaFor } from './json-schema.ts';
import { DEFAULT_TIME_ZONE, withTimeZone } from './shape.ts';
import { SkillError, type Plan, type Role, type Skill } from './types.ts';
import brokerCheck from './broker_check.ts';
import detentionNow from './detention_now.ts';
import getLoad from './get_load.ts';
import insightsSummary from './insights_summary.ts';
import invoiceCharges from './invoice_charges.ts';
import listDocuments from './list_documents.ts';
import listDrivers from './list_drivers.ts';
import listInvoices from './list_invoices.ts';
import listLoads from './list_loads.ts';
import loadMargin from './load_margin.ts';
import paymentPerformance from './payment_performance.ts';
import paymentsReceived from './payments_received.ts';
import receivablesAging from './receivables_aging.ts';
import revenueBy from './revenue_by.ts';

export const SKILLS: readonly Skill[] = [
  brokerCheck,
  detentionNow,
  getLoad,
  insightsSummary,
  invoiceCharges,
  listDocuments,
  listDrivers,
  listInvoices,
  listLoads,
  loadMargin,
  paymentPerformance,
  paymentsReceived,
  receivablesAging,
  revenueBy,
].sort((a, b) => a.name.localeCompare(b.name)) as readonly Skill[];

const BY_NAME = new Map(SKILLS.map((s) => [s.name, s]));

export function getSkill(name: string): Skill | undefined {
  return BY_NAME.get(name);
}

function allowed(skill: Skill, role: Role, plan: Plan): boolean {
  return skill.roles.includes(role) && skill.plans.includes(plan);
}

/** The skills this caller may use, sorted by name. */
export function skillsFor(role: Role, plan: Plan): Skill[] {
  return SKILLS.filter((s) => allowed(s, role, plan));
}

export function toolFor(skill: Skill): Anthropic.Beta.BetaTool {
  const schema = jsonSchemaFor(skill.input);
  return {
    name: skill.name,
    description: skill.description,
    strict: true,
    input_schema: {
      type: 'object',
      properties: (schema['properties'] ?? {}) as Record<string, unknown>,
      required: (schema['required'] ?? []) as string[],
      additionalProperties: false,
    },
  };
}

/** The `tools` array for one caller: strict, sorted by name. */
export function toolsFor(role: Role, plan: Plan): Anthropic.Beta.BetaTool[] {
  return skillsFor(role, plan).map(toolFor);
}

export interface SkillContext {
  scope: Scope;
  role: Role;
  plan: Plan;
  /** IANA zone of the asking user. Times in skill output are shown in it. Default America/Chicago. */
  timeZone?: string;
}

export type SkillResult =
  | { ok: true; output: unknown }
  | { ok: false; code: 'unknown_skill' | 'forbidden' | 'invalid_input' | 'not_allowed' | 'failed'; message: string };

/** Run one tool call. Never throws for anything the model caused. */
export async function runSkill(name: string, ctx: SkillContext, rawInput: unknown): Promise<SkillResult> {
  const skill = getSkill(name);
  if (!skill) return { ok: false, code: 'unknown_skill', message: `There is no tool named ${name}.` };
  if (!allowed(skill, ctx.role, ctx.plan)) {
    return { ok: false, code: 'forbidden', message: `${name} isn't available to a ${ctx.role} on the ${ctx.plan} plan.` };
  }
  if (skill.mode === 'write') {
    // Guardrail 5. Write skills arrive with the approval flow in Phase 2.2.
    return { ok: false, code: 'not_allowed', message: `${name} changes data, and Quinn can't do that yet.` };
  }
  const parsed = skill.input.safeParse(rawInput);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'invalid_input',
      message: parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; '),
    };
  }
  try {
    const output = await withTimeZone(ctx.timeZone ?? DEFAULT_TIME_ZONE, () => skill.run(ctx.scope, parsed.data));
    return { ok: true, output };
  } catch (err) {
    if (err instanceof SkillError) return { ok: false, code: 'failed', message: err.message };
    // Anything else is our bug, not the model's. Let the loop log and fail the question.
    throw err;
  }
}
