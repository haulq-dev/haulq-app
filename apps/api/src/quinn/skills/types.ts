/**
 * The skill shape. QUINN_BUILD_PLAN.md 1.2.
 *
 * A skill is one file in `quinn/skills/<name>.ts` that default-exports
 * `defineSkill({...})`. The registry (`registry.ts`) turns each into an
 * `Anthropic.Beta.BetaTool` with `strict: true`, filtered by the caller's role
 * and plan, sorted by name.
 *
 * Rules every skill follows:
 *
 *  - **`Scope` comes from the request.** `run` gets the caller's scope. No
 *    input field ever names an org; a skill can't be pointed at another
 *    tenant.
 *  - **Read skills wrap existing repository functions.** No new SQL here.
 *  - **Input is a zod object whose every field is required.** Optional
 *    inputs are `.nullable()`, which strict tool use handles; `.optional()`
 *    and `.default()` are refused by `jsonSchemaFor` (see `json-schema.ts`).
 *  - **Output is small and plain.** Dollars as numbers (not cents), dates as
 *    ISO strings, no raw rows. Everything a skill returns is sent to the
 *    model and billed as input tokens.
 *  - **`mode: 'write'` skills only propose.** Guardrail 5: the model never
 *    commits. Phase 1 registers none; `runSkill` refuses them until the
 *    approval flow (Phase 2.2) exists.
 */

import type { Scope } from '@haulq/db';
import type { z } from 'zod';

export type Role = 'owner' | 'dispatcher' | 'accountant' | 'driver';
export type Plan = 'carrier' | 'fleet';

/** Phase 1 roles: the office. Drivers wait for driver-scoped skills. */
export const OFFICE_ROLES: readonly Role[] = ['owner', 'dispatcher', 'accountant'];
export const ALL_PLANS: readonly Plan[] = ['carrier', 'fleet'];

export interface Skill<I extends z.AnyZodObject = z.AnyZodObject, O = unknown> {
  /** snake_case. The tool name the model sees. */
  name: string;
  /** Tells the model when to use it. Written for the model, not for people. */
  description: string;
  input: I;
  roles: readonly Role[];
  plans: readonly Plan[];
  mode: 'read' | 'write';
  /** Shown in the chat while it runs, e.g. "Checking invoices…". */
  status: string;
  run(scope: Scope, input: z.infer<I>): Promise<O>;
}

export function defineSkill<I extends z.AnyZodObject, O>(skill: Skill<I, O>): Skill<I, O> {
  return skill;
}

/** Thrown by a skill for a refusal the model should read (not found, ambiguous). */
export class SkillError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SkillError';
  }
}
