/**
 * HaulQ's own cost report for Quinn. QUINN_BUILD_PLAN.md 1.5.
 *
 *   GET /v1/admin/quinn/costs?days=30
 *   GET /v1/admin/quinn/usage?days=30   counts only, never question text
 *
 * Basic Auth (`QUINN_ADMIN_USER` / `QUINN_ADMIN_PASSWORD`), not a tenant
 * login: it covers every org. Registered only when `QUINN_ENABLED`. JSON
 * only; there is no admin screen.
 */

import { quinnCreditTotals, quinnDigestCosts, quinnSpendByDay, quinnUsage } from '@haulq/db';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { BasicAuthError, verifyBasicAuth } from '../auth/basic-auth.ts';
import { HttpError } from '../plugins/request-context.ts';

const QuerySchema = z.object({ days: z.coerce.number().int().min(1).max(366).default(30) });

const usd = (micros: number) => micros / 1_000_000;

interface OrgTotals {
  orgId: string;
  orgName: string;
  /** Pack credits bought, less refunds and chargebacks. */
  creditsSold: number;
  planCreditsGranted: number;
  adjustmentCredits: number;
  creditsUsed: number;
  /** Cost of answering questions (charged to the carrier in credits). */
  aiCostUsd: number;
  /** Weekly digests sent, and their cost, which HaulQ absorbs (1.7). */
  digests: number;
  digestCostUsd: number;
}

export async function quinnAdminRoutes(app: FastifyInstance) {
  const server = app.withTypeProvider<ZodTypeProvider>();

  const checkAdmin = (request: FastifyRequest) => {
    const { QUINN_ADMIN_USER: user, QUINN_ADMIN_PASSWORD: password } = app.env;
    if (!user || !password) {
      throw new HttpError(503, 'not_configured', 'The Quinn admin reports are not set up on this deployment.');
    }
    try {
      verifyBasicAuth(request.headers.authorization, user, password);
    } catch (err) {
      if (err instanceof BasicAuthError) {
        request.log.warn({ err: err.message }, 'rejected quinn admin request');
        throw new HttpError(401, 'invalid_credentials', err.explanation);
      }
      throw err;
    }
  };

  /** Whole UTC days, today included. */
  const sinceDays = (days: number) => {
    const since = new Date();
    since.setUTCHours(0, 0, 0, 0);
    since.setUTCDate(since.getUTCDate() - (days - 1));
    return since;
  };

  server.get(
    '/v1/admin/quinn/usage',
    {
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      schema: { tags: ['Quinn'], summary: 'How Quinn is used: counts, never question text', querystring: QuerySchema },
    },
    async (request, reply) => {
      checkAdmin(request);
      const since = sinceDays(request.query.days);
      const usage = await quinnUsage(app.db, since);
      reply.header('cache-control', 'no-store');
      return { since: since.toISOString(), days: request.query.days, ...usage };
    },
  );

  server.get(
    '/v1/admin/quinn/costs',
    {
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      schema: { tags: ['Quinn'], summary: "HaulQ's AI spend and credit totals", querystring: QuerySchema },
    },
    async (request, reply) => {
      checkAdmin(request);
      const since = sinceDays(request.query.days);

      const [spend, credits, digests] = await Promise.all([
        quinnSpendByDay(app.db, since),
        quinnCreditTotals(app.db, since),
        quinnDigestCosts(app.db, since),
      ]);

      const byOrg = new Map<string, OrgTotals & { micros: number; digestMicros: number }>();
      const orgTotals = (orgId: string, orgName: string) => {
        let t = byOrg.get(orgId);
        if (!t) {
          t = { orgId, orgName, creditsSold: 0, planCreditsGranted: 0, adjustmentCredits: 0, creditsUsed: 0, aiCostUsd: 0, digests: 0, digestCostUsd: 0, micros: 0, digestMicros: 0 };
          byOrg.set(orgId, t);
        }
        return t;
      };
      for (const c of credits) {
        const t = orgTotals(c.orgId, c.orgName);
        if (c.kind === 'usage') t.creditsUsed -= c.amount;
        else if (c.kind === 'expire') continue;
        else if (c.source === 'pack') t.creditsSold += c.amount;
        else if (c.source === 'plan') t.planCreditsGranted += c.amount;
        else t.adjustmentCredits += c.amount;
      }
      for (const r of spend) orgTotals(r.orgId, r.orgName).micros += r.costMicros;
      // Digest rows carry no org name; an org with no other Quinn activity in the window shows its id.
      for (const d of digests) {
        const t = orgTotals(d.orgId, byOrg.get(d.orgId)?.orgName ?? d.orgId);
        t.digests += d.digests;
        t.digestMicros += d.costMicros;
      }

      const orgList: OrgTotals[] = [...byOrg.values()]
        .sort((a, b) => b.micros + b.digestMicros - (a.micros + a.digestMicros))
        .map(({ micros, digestMicros, ...t }) => ({ ...t, aiCostUsd: usd(micros), digestCostUsd: usd(digestMicros) }));
      const sum = (pick: (t: OrgTotals) => number) => orgList.reduce((n, t) => n + pick(t), 0);

      reply.header('cache-control', 'no-store');
      return {
        since: since.toISOString(),
        days: request.query.days,
        totals: {
          creditsSold: sum((t) => t.creditsSold),
          planCreditsGranted: sum((t) => t.planCreditsGranted),
          adjustmentCredits: sum((t) => t.adjustmentCredits),
          creditsUsed: sum((t) => t.creditsUsed),
          aiCostUsd: usd(spend.reduce((n, r) => n + r.costMicros, 0)),
          digests: sum((t) => t.digests),
          digestCostUsd: usd(digests.reduce((n, d) => n + d.costMicros, 0)),
        },
        orgs: orgList,
        spend: spend.map(({ costMicros, ...r }) => ({ ...r, aiCostUsd: usd(costMicros) })),
      };
    },
  );
}
