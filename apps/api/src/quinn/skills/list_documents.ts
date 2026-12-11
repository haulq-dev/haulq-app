/** Wraps `listDocuments`: paperwork, newest first. */

import { listDocuments } from '@haulq/db';
import { z } from 'zod';
import { iso, resolveLoad } from './shape.ts';
import { ALL_PLANS, defineSkill, OFFICE_ROLES } from './types.ts';

const STATUSES = ['received', 'classifying', 'extracting', 'extracted', 'validated', 'rejected', 'quarantined'] as const;

export default defineSkill({
  name: 'list_documents',
  description:
    'Documents (rate confirmations, BOLs, PODs, lumper receipts...), newest first: kind, status, filename, ' +
    'when received and which load. Filter by load, kind, status, or only those not attached to any load. ' +
    'Use for "is the POD in for 1042", "what paperwork is missing".',
  input: z.object({
    load: z.string().nullable().describe('Only documents on this load (reference number or id). Null for any.'),
    kind: z.string().nullable().describe('Only this kind, e.g. "pod", "bol", "rate_confirmation". Null for any.'),
    status: z.enum(STATUSES).nullable().describe('Only this status. Null for any.'),
    unattached: z.boolean().nullable().describe('True for only documents no load claims yet. Null for any.'),
    limit: z.number().int().min(1).max(50).describe('Most documents to return, 1-50. Use 20 unless the user wants more or fewer.'),
  }),
  roles: OFFICE_ROLES,
  plans: ALL_PLANS,
  mode: 'read',
  status: 'Checking paperwork…',
  async run(s, input) {
    const loadId = input.load ? (await resolveLoad(s, input.load)).id : undefined;
    const page = await listDocuments(s, {
      loadId,
      kind: input.kind ?? undefined,
      status: input.status ?? undefined,
      unattached: input.unattached ?? undefined,
      limit: input.limit,
    });
    return {
      documents: page.items.map((d) => ({
        id: d.id,
        kind: d.kind,
        status: d.status,
        filename: d.filename,
        receivedAt: iso(d.receivedAt),
        loadId: d.loadId,
        rejectionReason: d.rejectionReason,
      })),
      more: page.nextCursor !== null,
    };
  },
});
