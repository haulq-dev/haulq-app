/**
 * The event catalogue.
 *
 * Every event HaulQ can record is declared here, with the shape of its payload
 * and — the part that matters — a function that turns that payload into a
 * sentence a carrier can read.
 *
 * ---------------------------------------------------------------------------
 * Why the explanation is a function in a registry, not a string at the call site
 * ---------------------------------------------------------------------------
 *
 * Guardrail 6 requires human-readable explanations, and section 8 sells
 * explainable control as a place HaulQ wins. Left to call sites, that decays in
 * a predictable way: the first writer produces "Booked load 1042 with Acme
 * Logistics at $2,400", the fifth produces "status changed", and by the time
 * anyone notices, the log has two years of rows in a dozen registers and no way
 * to fix the old ones — `event_log` is append-only by design.
 *
 * Declaring it here makes the sentence part of the event's definition. Adding a
 * verb without one does not compile, and improving the phrasing is one edit
 * rather than a search across the codebase.
 *
 * Keep the sentences specific and past-tense. "Recommended load 1042 because it
 * clears $1.94/total mile against your $1.60 floor" is the bar. "Score 72" is
 * not: it is the input to an explanation, not an explanation.
 */

/** Formats minor units for prose. 240000 → "$2,400.00". */
export function formatMoney(amount: number, currency = 'USD'): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency,
  }).format(amount / 100);
}

/** "Wichita, KS". */
export function formatPlace(city: string, state: string): string {
  return `${city}, ${state}`;
}

/** How a load is named in prose. Carriers say "load 1042", never a uuid. */
export function formatLoad(reference: number): string {
  return `load ${reference}`;
}

/** Same idea as `formatLoad`, for the number on a factoring packet's cover sheet. */
export function formatInvoice(reference: number): string {
  return `invoice ${reference}`;
}

/**
 * One event's definition: what it is about, and how to describe it.
 *
 * `subjectType` is fixed per verb rather than passed in, because a verb that can
 * be about two different kinds of thing is two verbs.
 */
export interface EventDefinition<Payload> {
  subjectType: string;
  describe: (payload: Payload) => string;
  /**
   * Outbox topic, when something must happen as a consequence. Omitted for
   * events that are purely a record.
   *
   * The outbox row is written in the same transaction as the event, so a
   * consequence is never triggered for a change that rolled back.
   */
  topic?: string;
}

const define = <P>(d: EventDefinition<P>) => d;

/**
 * Phase 0's verbs.
 *
 * Deliberately small. Each phase adds its own, and a verb with no writer is
 * a guess about what a future feature will want to say.
 */
export const eventCatalog = {
  // --- org and membership ------------------------------------------------

  'org.created': define<{ name: string }>({
    subjectType: 'org',
    describe: (p) => `Created the ${p.name} account on HaulQ.`,
    // An email to the HaulQ team, so a new carrier gets reviewed for the pilot.
    topic: 'org.created',
  }),

  'org.profile_updated': define<{ changed: string[] }>({
    subjectType: 'org',
    describe: (p) => `Updated the carrier profile (${p.changed.join(', ')}).`,
  }),

  /** Written by the Stripe webhook — see `applySubscriptionUpdate` in `repositories/orgs.ts`. */
  'org.subscription_updated': define<{
    status: string;
    plan?: string | undefined;
    stripeSubscriptionId?: string | undefined;
  }>({
    subjectType: 'org',
    describe: (p) =>
      p.plan
        ? `Subscription for the ${p.plan} plan is now ${p.status}.`
        : `Subscription is now ${p.status}.`,
  }),

  'org.operating_facts_updated': define<{
    changed: string[];
    completeForScoring: boolean;
  }>({
    subjectType: 'org',
    // Says what the change unlocked, not just that it happened. Until these are
    // complete, every margin figure HaulQ shows is an estimate built on a
    // default, and the carrier deserves to know which state they are in.
    describe: (p) =>
      `Updated operating costs (${p.changed.join(', ')}). ` +
      (p.completeForScoring
        ? 'Margin estimates now use your figures.'
        : 'Margin estimates still use defaults until cost per mile and fixed weekly cost are both set.'),
  }),

  'org.operating_facts_reconciled': define<{
    loadCount: number;
    periodDays: number;
  }>({
    subjectType: 'org',
    // Phase 0's exit gate. Worth an event of its own: it is the moment the
    // scoring engine stops running on guesses.
    describe: (p) =>
      `Reconciled operating costs against ${p.loadCount} loads over the last ` +
      `${p.periodDays} days. Scoring now uses measured figures rather than estimates.`,
  }),

  /**
   * No `topic` here, deliberately.
   *
   * The email has to contain the invitation link, and the link is the raw
   * token — which this payload does not have and must not have. `event_log` is
   * append-only and kept forever; a live credential written into it could never
   * be removed, only expired around.
   *
   * So `inviteMember` enqueues the `member.invite_email` message itself, in the
   * same transaction, carrying the token. This entry stays the audit record and
   * nothing more. See the note above the enqueue in
   * `repositories/members.ts`.
   */
  'member.invited': define<{ email: string; role: string }>({
    subjectType: 'org',
    describe: (p) => `Invited ${p.email} to join as ${p.role}.`,
  }),

  'member.invite_revoked': define<{ email: string }>({
    subjectType: 'org',
    describe: (p) => `Withdrew the invitation sent to ${p.email}.`,
  }),

  'member.joined': define<{ email: string; role: string }>({
    subjectType: 'org',
    describe: (p) => `${p.email} joined the account as ${p.role}.`,
  }),

  'member.role_changed': define<{ email: string; from: string; to: string }>({
    subjectType: 'org',
    describe: (p) => `Changed ${p.email} from ${p.from} to ${p.to}.`,
  }),

  'member.removed': define<{ email: string }>({
    subjectType: 'org',
    describe: (p) => `Removed ${p.email} from the account.`,
  }),

  // --- brokers ---------------------------------------------------------------

  /**
   * PHASE_2_PLAN.md section 7's detention-threshold decision, landed:
   * per-broker, same reasoning `paymentTermsDays` already gets. Worth its
   * own line because it changes what the tracking page calls detention on
   * every future load with this broker — a carrier revisiting why a load
   * did or didn't show detention needs to find when this changed.
   */
  'broker.detention_threshold_updated': define<{
    brokerName: string;
    freeMinutes: number | null;
  }>({
    subjectType: 'broker',
    describe: (p) =>
      p.freeMinutes === null
        ? `Cleared ${p.brokerName}'s detention free time — back to the two-hour default.`
        : `Set ${p.brokerName}'s detention free time to ${p.freeMinutes} minutes.`,
  }),

  /**
   * Phase 0b. A carrier putting a broker's MC/USDOT number on file — the
   * fact `resolveBroker` never learns from a load, and the one
   * `recordVerification` needs before there is anything to check.
   */
  'broker.docket_updated': define<{ brokerName: string; changed: string[] }>({
    subjectType: 'broker',
    describe: (p) => `Updated ${p.brokerName}'s ${p.changed.join(' and ')}.`,
  }),

  /**
   * Phase 0b. `operatingStatus` is null when the source found nothing at
   * all for the number on file — worth its own sentence rather than folding
   * into "Unknown", since a broker with no FMCSA record is a different
   * problem than one FMCSA simply has no authority opinion on.
   */
  'broker.verified': define<{
    brokerName: string;
    operatingStatus: string | null;
    source: string;
  }>({
    subjectType: 'broker',
    describe: (p) =>
      p.operatingStatus
        ? `Checked ${p.brokerName} against ${p.source}: ${p.operatingStatus.toLowerCase()}.`
        : `Checked ${p.brokerName} against ${p.source} — nothing found for the number on file.`,
  }),

  /**
   * The nightly re-check's own verb — deliberately separate from
   * `broker.verified` rather than reusing it with a different payload
   * shape. `broker.verified` fires on every on-demand check regardless of
   * outcome; this one fires only when a re-check's answer actually
   * disagrees with the last one, which is a distinct enough fact (and a
   * distinct enough audience — this is also what the watchlist email is
   * built from) to earn its own line in the log rather than being inferred
   * from two `broker.verified` entries read side by side.
   */
  'broker.verification_changed': define<{
    brokerName: string;
    previousStatus: string | null;
    newStatus: string | null;
    source: string;
  }>({
    subjectType: 'broker',
    describe: (p) => {
      const from = p.previousStatus ? p.previousStatus.toLowerCase() : 'no record';
      const to = p.newStatus ? p.newStatus.toLowerCase() : 'nothing found';
      return `${p.brokerName}'s status with ${p.source} changed from ${from} to ${to} on a nightly re-check.`;
    },
    topic: 'broker.verification_changed',
  }),

  // --- fleet ---------------------------------------------------------------

  'truck.added': define<{ label: string; equipment: string }>({
    subjectType: 'truck',
    describe: (p) => `Added ${p.label} (${p.equipment.toLowerCase().replace('_', ' ')}).`,
  }),

  /**
   * Everything about a truck except its capabilities and its in/out-of-service
   * status — each of those already has its own verb below, for the same
   * reason `truck.capabilities_updated`'s own comment gives: they quietly
   * change which loads are visible or assignable, and deserve a sentence a
   * carrier can find rather than being folded into a generic "updated".
   * `fields` names what changed, same restraint `load_stop.updated` uses —
   * a raw dimension is not a sentence anyone reads.
   */
  'truck.updated': define<{ label: string; fields: string[] }>({
    subjectType: 'truck',
    describe: (p) => `Updated ${p.label}: ${p.fields.join(', ')}.`,
  }),

  'truck.capabilities_updated': define<{
    label: string;
    added: string[];
    removed: string[];
  }>({
    subjectType: 'truck',
    // Spelled out because this quietly changes which loads are visible, and a
    // carrier wondering "why did the liftgate loads disappear" needs to find
    // this row.
    describe: (p) => {
      const parts: string[] = [];
      if (p.added.length) parts.push(`added ${p.added.join(', ')}`);
      if (p.removed.length) parts.push(`removed ${p.removed.join(', ')}`);
      const change = parts.length ? parts.join(' and ') : 'made no changes';
      return (
        `Updated what ${p.label} can do: ${change}. ` +
        `This changes which loads are matched to it.`
      );
    },
  }),

  'truck.deactivated': define<{ label: string; reason?: string }>({
    subjectType: 'truck',
    describe: (p) =>
      `Took ${p.label} out of service${p.reason ? `: ${p.reason}` : '.'}`,
  }),

  'truck.reactivated': define<{ label: string }>({
    subjectType: 'truck',
    describe: (p) => `Put ${p.label} back in service.`,
  }),

  'truck.motive_vehicle_matched': define<{ label: string; motiveVehicleId: number | null }>({
    subjectType: 'truck',
    describe: (p) =>
      p.motiveVehicleId === null
        ? `Unmatched ${p.label} from its Motive vehicle.`
        : `Matched ${p.label} to Motive vehicle ${p.motiveVehicleId} — its position now syncs automatically.`,
  }),

  'driver.added': define<{ name: string }>({
    subjectType: 'driver',
    describe: (p) => `Added driver ${p.name}.`,
  }),

  'driver.updated': define<{ name: string; fields: string[] }>({
    subjectType: 'driver',
    describe: (p) => `Updated driver ${p.name}: ${p.fields.join(', ')}.`,
  }),

  'driver.removed': define<{ name: string }>({
    subjectType: 'driver',
    describe: (p) => `Took ${p.name} off the driver roster.`,
  }),

  /**
   * `drivers.userId` going from null to set — the moment a roster row
   * (dispatcher-entered, possibly long before any app existed) becomes a
   * real login. Its own verb rather than folding into `member.joined`
   * because the two answer different questions: that one says who has
   * access to the account, this one says which driver record a specific
   * login now controls.
   */
  'driver.linked': define<{ name: string; email: string }>({
    subjectType: 'driver',
    describe: (p) => `Linked driver ${p.name} to the account signed in as ${p.email}.`,
  }),

  // --- loads ---------------------------------------------------------------

  'load.created': define<{
    reference: number;
    origin: string;
    destination: string;
    source: string;
  }>({
    subjectType: 'load',
    describe: (p) =>
      `Created ${formatLoad(p.reference)}, ${p.origin} to ${p.destination}` +
      `${p.source === 'manual' ? '' : ` (from ${p.source.replace('_', ' ')})`}.`,
  }),

  'load.booked': define<{
    reference: number;
    brokerName: string;
    rateAmount: number;
    rateCurrency: string;
  }>({
    subjectType: 'load',
    describe: (p) =>
      `Booked ${formatLoad(p.reference)} with ${p.brokerName} at ` +
      `${formatMoney(p.rateAmount, p.rateCurrency)}.`,
    topic: 'load.booked',
  }),

  /**
   * Phase 0b-ii. FMCSA's automatic authority check, advisory only —
   * guardrail 5's posture, same as operating-facts and document
   * validation: warn, never silently refuse. Fires alongside
   * `load.booked`, never instead of it, only when the broker's latest
   * FMCSA check on file says "Not authorized" outright. `operatingStatus`
   * is deliberately not a payload field: this verb only ever means one
   * thing, so the sentence says it directly rather than interpolating a
   * status that could be undefined.
   */
  'load.booked_with_authority_warning': define<{
    reference: number;
    brokerName: string;
    source: string;
  }>({
    subjectType: 'load',
    describe: (p) =>
      `Booked ${formatLoad(p.reference)} with ${p.brokerName} even though ` +
      `${p.source} currently shows them as not authorized to operate. ` +
      `Confirm their authority before dispatching.`,
  }),

  /**
   * A load got a driver it didn't have: at creation, or reassigned. Separate
   * from `load.assigned`, which is about the truck and fires on every truck
   * save, because this one wakes a phone: the driver's own "you've been given
   * load 1042" push (MOBILE_PARITY_PLAN.md section 7). `driverId` is carried
   * so the handler can find that driver's login without a second lookup by
   * name.
   */
  'load.driver_assigned': define<{ reference: number; driverId: string; driverName: string }>({
    subjectType: 'load',
    describe: (p) => `Assigned ${p.driverName} to ${formatLoad(p.reference)}.`,
    topic: 'load.driver_assigned',
  }),

  'load.assigned': define<{
    reference: number;
    truckLabel: string;
    driverName?: string;
  }>({
    subjectType: 'load',
    describe: (p) =>
      `Assigned ${formatLoad(p.reference)} to ${p.truckLabel}` +
      `${p.driverName ? `, driven by ${p.driverName}` : ''}.`,
  }),

  /**
   * The moves that are not milestones.
   *
   * `quoted`, `dispatched`, `in_transit`, `invoiced` and `paid` do not each
   * earn a verb — five near-identical entries would be five sentences to keep
   * consistent for no gain. But they still belong in the log: guardrail 6 asks
   * for an audit trail, not a highlights reel, and "when did this go to
   * invoiced" is a question Pay will be asked to answer.
   *
   * Both ends are in the payload so the sentence reads without joining back to
   * the row, which matters because the row has moved on since.
   */
  'load.status_changed': define<{ reference: number; from: string; to: string }>({
    subjectType: 'load',
    describe: (p) =>
      `Moved ${formatLoad(p.reference)} from ${p.from.replace('_', ' ')} to ` +
      `${p.to.replace('_', ' ')}.`,
  }),

  'load.delivered': define<{ reference: number; deliveredAt: string }>({
    subjectType: 'load',
    describe: (p) => `Delivered ${formatLoad(p.reference)}.`,
  }),

  'load.cancelled': define<{ reference: number; reason: string }>({
    subjectType: 'load',
    describe: (p) => `Cancelled ${formatLoad(p.reference)}: ${p.reason}`,
  }),

  /**
   * A stop's coordinates or appointment window, corrected after the load
   * already existed — `updateLoadStop` in `repositories/loads.ts`. `fields`
   * names what changed rather than the raw values: a lat/lng pair or an ISO
   * timestamp is not a sentence anyone reads, and "coordinates" is the fact
   * a carrier scanning the timeline actually wants — that this stop's
   * location was corrected, not what the correction was.
   */
  'load_stop.updated': define<{
    reference: number;
    stopSeq: number;
    city: string;
    state: string;
    fields: string[];
  }>({
    subjectType: 'load',
    describe: (p) =>
      `Updated stop ${p.stopSeq} (${formatPlace(p.city, p.state)}) on ` +
      `${formatLoad(p.reference)}: ${p.fields.join(', ')}.`,
  }),

  'load.reconciled': define<{
    reference: number;
    expectedMarginAmount: number;
    actualMarginAmount: number;
    currency: string;
  }>({
    subjectType: 'load',
    // The closed loop from section 8. Naming both numbers in the sentence is
    // the point — the gap is what tunes the scoring.
    describe: (p) => {
      const expected = formatMoney(p.expectedMarginAmount, p.currency);
      const actual = formatMoney(p.actualMarginAmount, p.currency);
      const delta = p.actualMarginAmount - p.expectedMarginAmount;
      const direction =
        delta === 0 ? 'exactly as expected' : delta > 0 ? 'better' : 'worse';
      return (
        `Reconciled ${formatLoad(p.reference)}: expected ${expected}, ` +
        `actually made ${actual} — ${direction} than predicted.`
      );
    },
  }),

  // --- imports -------------------------------------------------------------

  'import.uploaded': define<{ filename: string; rowCount: number }>({
    subjectType: 'import',
    describe: (p) => `Uploaded ${p.filename} with ${p.rowCount} rows.`,
  }),

  'import.committed': define<{
    filename: string;
    committed: number;
    skipped: number;
  }>({
    subjectType: 'import',
    describe: (p) =>
      `Imported ${p.committed} loads from ${p.filename}` +
      `${p.skipped ? `, skipping ${p.skipped} rows with errors` : ''}.`,
    topic: 'import.committed',
  }),

  'import.failed': define<{ filename: string; reason: string }>({
    subjectType: 'import',
    describe: (p) => `Could not import ${p.filename}: ${p.reason}`,
  }),

  // --- documents -----------------------------------------------------------

  'document.received': define<{ kind: string; from: string }>({
    subjectType: 'document',
    describe: (p) => `Received a ${p.kind.replace('_', ' ')} from ${p.from}.`,
    topic: 'document.received',
  }),

  /**
   * Attaching is a human decision often enough to be worth its own verb. A
   * rate confirmation that arrives by email before the load exists gets matched
   * later — by a person, or by a model — and "which document was hung on this
   * load, and by whom" is a question a dispute asks directly.
   */
  'document.attached': define<{ kind: string; loadReference: number }>({
    subjectType: 'document',
    describe: (p) =>
      `Attached the ${p.kind.replace('_', ' ')} to ${formatLoad(p.loadReference)}.`,
  }),

  /**
   * Recorded because guardrail 5 makes a model's reads auditable, not because
   * anything downstream reacts to it — hence no topic. `extractorVersion` is in
   * the sentence so a bad prompt is findable in the log rather than only in a
   * column.
   */
  'document.extracted': define<{
    kind: string;
    fieldCount: number;
    extractorVersion: string;
  }>({
    subjectType: 'document',
    describe: (p) =>
      `Read ${p.fieldCount} ${p.fieldCount === 1 ? 'field' : 'fields'} off the ` +
      `${p.kind.replace('_', ' ')} using ${p.extractorVersion}.`,
  }),

  'document.validated': define<{ kind: string; loadReference: number }>({
    subjectType: 'document',
    describe: (p) =>
      `Checked the ${p.kind.replace('_', ' ')} against ` +
      `${formatLoad(p.loadReference)} and everything agrees.`,
  }),

  'document.rejected': define<{
    kind: string;
    loadReference: number;
    reason: string;
  }>({
    subjectType: 'document',
    describe: (p) =>
      `The ${p.kind.replace('_', ' ')} does not match ` +
      `${formatLoad(p.loadReference)}: ${p.reason}`,
    topic: 'document.rejected',
  }),

  // --- pay -------------------------------------------------------------
  //
  // PHASE_1_PLAN.md section 5's three sentences, each getting the verbs its
  // own state machine needs. `invoice.sent` and `invoice.paid` also move
  // `loads.status` (see `repositories/pay.ts`'s `advanceLoad`), which is why
  // their sentences name the load as well as the invoice — a carrier reading
  // the timeline should not have to cross-reference which load an invoice
  // was for.

  'invoice.generated': define<{
    reference: number;
    loadReference: number;
    totalAmount: number;
    totalCurrency: string;
  }>({
    subjectType: 'invoice',
    describe: (p) =>
      `Generated ${formatInvoice(p.reference)} for ${formatLoad(p.loadReference)}, ` +
      `${formatMoney(p.totalAmount, p.totalCurrency)}.`,
  }),

  'invoice.sent': define<{
    reference: number;
    loadReference: number;
    totalAmount: number;
    totalCurrency: string;
  }>({
    subjectType: 'invoice',
    describe: (p) =>
      `Sent ${formatInvoice(p.reference)} for ${formatLoad(p.loadReference)}, ` +
      `${formatMoney(p.totalAmount, p.totalCurrency)}.`,
  }),

  'invoice.paid': define<{
    reference: number;
    loadReference: number;
    totalAmount: number;
    totalCurrency: string;
  }>({
    subjectType: 'invoice',
    // What "receivables aging" and "payment speed" both resolve against —
    // the moment an invoice's payments finally cover its total.
    describe: (p) =>
      `${formatInvoice(p.reference)} for ${formatLoad(p.loadReference)} is now ` +
      `fully paid: ${formatMoney(p.totalAmount, p.totalCurrency)}.`,
    // A push to the owner and accountant (MOBILE_PARITY_PLAN.md section 7).
    topic: 'invoice.paid',
  }),

  'invoice.voided': define<{ reference: number; reason: string }>({
    subjectType: 'invoice',
    describe: (p) => `Voided ${formatInvoice(p.reference)}: ${p.reason}`,
  }),

  'factoring_company.added': define<{ name: string }>({
    subjectType: 'factoring_company',
    describe: (p) => `Added ${p.name} as a factoring company.`,
  }),

  /**
   * A human decision — which of a load's documents go to which factor —
   * worth its own line for the same reason `document.attached` is: a
   * rejected packet gets re-examined later, and "what did we send them" is
   * the first question.
   */
  'factoring_packet.assembled': define<{
    invoiceReference: number;
    factoringCompanyName: string;
    documentCount: number;
  }>({
    subjectType: 'factoring_packet',
    describe: (p) =>
      `Assembled a factoring packet for ${formatInvoice(p.invoiceReference)} — ` +
      `${p.documentCount} ${p.documentCount === 1 ? 'document' : 'documents'} — ` +
      `for ${p.factoringCompanyName}.`,
  }),

  /**
   * `topic` is here for the future the estimate names but this phase does not
   * build: an outbox consumer that emails the packet, the way
   * `document.received` already drives intake and `invite-email.ts` already
   * drives a templated send. Until that consumer exists the row queues and
   * nothing drains it, which is inert, not broken.
   */
  'factoring_packet.submitted': define<{
    invoiceReference: number;
    factoringCompanyName: string;
  }>({
    subjectType: 'factoring_packet',
    describe: (p) =>
      `Submitted ${formatInvoice(p.invoiceReference)} to ${p.factoringCompanyName}.`,
    topic: 'factoring_packet.submitted',
  }),

  'factoring_packet.accepted': define<{
    invoiceReference: number;
    factoringCompanyName: string;
  }>({
    subjectType: 'factoring_packet',
    describe: (p) =>
      `${p.factoringCompanyName} accepted ${formatInvoice(p.invoiceReference)}.`,
  }),

  'factoring_packet.rejected': define<{
    invoiceReference: number;
    factoringCompanyName: string;
    reason: string;
  }>({
    subjectType: 'factoring_packet',
    describe: (p) =>
      `${p.factoringCompanyName} rejected ${formatInvoice(p.invoiceReference)}: ${p.reason}`,
    topic: 'factoring_packet.rejected',
  }),

  'factoring_packet.funded': define<{
    invoiceReference: number;
    factoringCompanyName: string;
    amount: number;
    currency: string;
  }>({
    subjectType: 'factoring_packet',
    describe: (p) =>
      `${p.factoringCompanyName} funded ${formatInvoice(p.invoiceReference)}: ` +
      `${formatMoney(p.amount, p.currency)}.`,
  }),

  'payment.recorded': define<{
    invoiceReference: number;
    amount: number;
    currency: string;
    source: string;
  }>({
    subjectType: 'payment',
    describe: (p) =>
      `Recorded ${formatMoney(p.amount, p.currency)} against ` +
      `${formatInvoice(p.invoiceReference)} from ` +
      `${p.source === 'factor' ? 'the factor' : 'the broker, direct'}.`,
  }),

  // --- credentials ---------------------------------------------------------

  'board_credential.connected': define<{ board: string }>({
    subjectType: 'board_credential',
    describe: (p) => `Connected your ${p.board} account.`,
  }),

  'board_credential.failed': define<{ board: string; error: string }>({
    subjectType: 'board_credential',
    describe: (p) =>
      `Could not sign in to ${p.board}: ${p.error}. Load search is paused ` +
      `until this is fixed.`,
    topic: 'board_credential.failed',
  }),

  'board_credential.disconnected': define<{ board: string }>({
    subjectType: 'board_credential',
    describe: (p) => `Disconnected your ${p.board} account.`,
  }),

  // --- mailbox connections — FEATURE_REQUESTS_PLAN.md section 1 -----------

  'mailbox_connection.connected': define<{ provider: string }>({
    subjectType: 'mailbox_connection',
    describe: (p) => `Connected your mailbox through ${p.provider}. Rate confirmations sent there will come in automatically.`,
  }),

  'mailbox_connection.disconnected': define<{ provider: string }>({
    subjectType: 'mailbox_connection',
    describe: (p) => `Disconnected your ${p.provider} mailbox. Rate confirmations will need to be forwarded again.`,
  }),

  // --- outbound — FEATURE_REQUESTS_PLAN.md section 8 ----------------------
  //
  // What HaulQ sends in a carrier's name. Shadow drafts are rows in
  // `outbound_messages`, not events: nothing happened yet. An event fires
  // when something actually did — a send, a failure, a person's decision,
  // or the carrier changing how much freedom the system has.

  'outbound.sent': define<{ actionType: string; to: string; subject: string }>({
    subjectType: 'outbound_message',
    describe: (p) => `Sent "${p.subject}" to ${p.to} on your behalf.`,
  }),

  'outbound.failed': define<{ actionType: string; to: string; error: string }>({
    subjectType: 'outbound_message',
    describe: (p) => `Could not send a message to ${p.to}: ${p.error}.`,
  }),

  'outbound.approved': define<{ actionType: string; to: string }>({
    subjectType: 'outbound_message',
    describe: (p) => `Approved a message to ${p.to}.`,
  }),

  'outbound.rejected': define<{ actionType: string; to: string }>({
    subjectType: 'outbound_message',
    describe: (p) => `Rejected a drafted message to ${p.to}.`,
  }),

  /**
   * One per org per autopilot pass, not one per draft: the loop can prepare
   * a dozen messages in one sweep, and a dozen emails is how a notification
   * gets muted. `waiting` is the whole queue as it stands, so the email says
   * what is actually there rather than only what this pass added. The topic
   * is what makes an approval queue something a person hears about instead
   * of a place they have to remember to look.
   */
  'outbound.awaiting_approval': define<{ count: number; waiting: number }>({
    subjectType: 'org',
    describe: (p) =>
      `Autopilot prepared ${p.count} message${p.count === 1 ? '' : 's'} for your approval ` +
      `(${p.waiting} waiting in all).`,
    topic: 'outbound.awaiting_approval',
  }),

  'outbound.marked': define<{ actionType: string; to: string; verdict: string }>({
    subjectType: 'outbound_message',
    describe: (p) => `Marked the preview to ${p.to} as ${p.verdict === 'right' ? 'right' : 'wrong'}.`,
  }),
  'load_proposal.created': define<{ filename: string; stops: number; proposalId: string }>({
    subjectType: 'load_proposal',
    describe: (p) => `Read ${p.filename} as a possible load with ${p.stops} stop${p.stops === 1 ? '' : 's'}, waiting for someone to look.`,
    // Tells whoever dispatches: the proposal is only useful if someone looks.
    topic: 'load_proposal.created',
  }),
  'load_proposal.accepted': define<{ filename: string; reference: number }>({
    subjectType: 'load_proposal',
    describe: (p) => `Created load ${p.reference} from ${p.filename}.`,
  }),
  'load_proposal.attached': define<{ filename: string; reference: number }>({
    subjectType: 'load_proposal',
    describe: (p) => `Attached ${p.filename} to the existing load ${p.reference} instead of creating a new one.`,
  }),
  'load_proposal.dismissed': define<{ filename: string }>({
    subjectType: 'load_proposal',
    describe: (p) => `Dismissed ${p.filename}: it was not a load to create.`,
  }),
  'outbound.expired': define<{ actionType: string; to: string; subject: string }>({
    subjectType: 'outbound_message',
    describe: (p) => `Withdrew the drafted message to ${p.to} ("${p.subject}") — it went out of date before anyone approved it.`,
  }),

  'outbound.sending_changed': define<{ enabled: boolean }>({
    subjectType: 'mailbox_connection',
    describe: (p) =>
      p.enabled
        ? 'Turned on sending from your mailbox.'
        : 'Turned off sending from your mailbox. Everything is held for review until it is back on.',
  }),

  'outbound.mode_changed': define<{ actionType: string; mode: string }>({
    subjectType: 'autonomy_setting',
    describe: (p) => `Set "${p.actionType}" to ${p.mode}.`,
  }),

  // --- track — Phase 2a --------------------------------------------------
  //
  // PHASE_2_PLAN.md section 4's exit gate, restated: a driver can report
  // arrival, loading and departure without a phone call, a broker can watch
  // it happen without an account. `load_stop.checkin` collapses the four
  // milestones into one verb with a `milestone` field — same reasoning
  // `load.status_changed` already applies to five near-identical load
  // transitions: five near-identical sentences are five places to drift.
  // Position pings are deliberately absent — see `track.ts`'s module note
  // on why they are telemetry, not an event.

  'load_stop.checkin': define<{
    reference: number;
    stopSeq: number;
    stopType: string;
    city: string;
    state: string;
    milestone: 'arrived' | 'loading_started' | 'loading_ended' | 'departed';
  }>({
    subjectType: 'load',
    describe: (p) => {
      const place = formatPlace(p.city, p.state);
      const verb: Record<typeof p.milestone, string> = {
        arrived: `Arrived at stop ${p.stopSeq}`,
        loading_started: `Started loading at stop ${p.stopSeq}`,
        loading_ended: `Finished loading at stop ${p.stopSeq}`,
        departed: `Departed stop ${p.stopSeq}`,
      };
      return `${verb[p.milestone]} (${place}) on ${formatLoad(p.reference)}.`;
    },
  }),

  'load_stop.checkin_undone': define<{
    reference: number;
    stopSeq: number;
    stopType: string;
    city: string;
    state: string;
    milestone: 'arrived' | 'loading_started' | 'loading_ended' | 'departed';
  }>({
    subjectType: 'load',
    describe: (p) => {
      const place = formatPlace(p.city, p.state);
      const verb: Record<typeof p.milestone, string> = {
        arrived: 'arrival',
        loading_started: 'loading start',
        loading_ended: 'loading end',
        departed: 'departure',
      };
      return `Undid the ${verb[p.milestone]} report at stop ${p.stopSeq} (${place}) on ${formatLoad(p.reference)}.`;
    },
  }),

  'track.checkin_link_issued': define<{ reference: number }>({
    subjectType: 'load',
    describe: (p) => `Issued a driver check-in link for ${formatLoad(p.reference)}.`,
  }),

  'track.checkin_link_revoked': define<{ reference: number }>({
    subjectType: 'load',
    describe: (p) => `Revoked the driver check-in link for ${formatLoad(p.reference)}.`,
  }),

  'track.visibility_link_issued': define<{ reference: number }>({
    subjectType: 'load',
    describe: (p) => `Issued a tracking link for ${formatLoad(p.reference)}.`,
  }),

  'track.visibility_link_revoked': define<{ reference: number }>({
    subjectType: 'load',
    describe: (p) => `Revoked the tracking link for ${formatLoad(p.reference)}.`,
  }),

  /**
   * "Automatic status updates, escalating to a human on exceptions" — Track's
   * own promise, and this is the escalation. `hoursSinceActivity` is in the
   * sentence rather than just the threshold, because a load quiet for eleven
   * hours reads differently than one quiet for four, and the dispatcher
   * reading this in their inbox should know which they're looking at without
   * opening the app.
   */
  'track.exception_alerted': define<{ reference: number; hoursSinceActivity: number }>({
    subjectType: 'load',
    describe: (p) =>
      `No check-in or position update on ${formatLoad(p.reference)} in over ` +
      `${p.hoursSinceActivity} hours while in transit. Flagged for follow-up.`,
    topic: 'track.exception_alerted',
  }),

  'track.detention_alerted': define<{
    reference: number;
    stopId: string;
    stopSeq: number;
    city: string;
    state: string;
    detentionMinutes: number;
  }>({
    subjectType: 'load',
    describe: (p) =>
      `Detention past free time at stop ${p.stopSeq} (${formatPlace(p.city, p.state)}) on ` +
      `${formatLoad(p.reference)}: ${p.detentionMinutes} minutes over. Flagged for follow-up.`,
    topic: 'track.detention_alerted',
  }),

  // --- Quinn credits (QUINN_BUILD_PLAN.md 1.3) ---------------------------

  /**
   * One per answered question. The actor is always the agent, with the person
   * it answered in `onBehalfOfUserId`, so "everything Quinn charged" is the
   * log's agent index.
   */
  'quinn.charged': define<{
    credits: number;
    model: string;
    route: string;
    modelCalls: number;
    costMicros: number;
    stopReason: string;
  }>({
    subjectType: 'quinn_message',
    describe: (p) =>
      `Charged ${p.credits} Quinn ${p.credits === 1 ? 'credit' : 'credits'} for an answer ` +
      `(${p.modelCalls} model ${p.modelCalls === 1 ? 'call' : 'calls'} on ${p.model}).`,
  }),

  /** The once-a-week marker, written before the digest's model call. */
  'quinn.digest_claimed': define<{ week: string }>({
    subjectType: 'org',
    describe: (p) => `Started the weekly Quinn digest for the week of ${p.week}.`,
  }),

  /** What the digest's model call did and cost us. The carrier is charged nothing. */
  'quinn.digest': define<{
    week: string;
    outcome: 'sent' | 'rejected' | 'failed';
    emails: number;
    model: string;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    costMicros: number;
  }>({
    subjectType: 'org',
    describe: (p) =>
      p.outcome === 'sent'
        ? `Emailed the weekly Quinn digest to ${p.emails} ${p.emails === 1 ? 'person' : 'people'}.`
        : p.outcome === 'rejected'
          ? "Dropped the weekly Quinn digest: its wording didn't pass the figures check."
          : "Couldn't email the weekly Quinn digest.",
  }),

  'credits.granted': define<{ source: string; credits: number; expiresAt: string | null }>({
    subjectType: 'credit_lot',
    describe: (p) =>
      `Added ${p.credits} Quinn credits (${p.source})` +
      (p.expiresAt ? `, expiring ${p.expiresAt.slice(0, 10)}.` : '.'),
  }),

  'credits.removed': define<{ reason: 'expire' | 'refund' | 'chargeback'; credits: number }>({
    subjectType: 'credit_lot',
    describe: (p) =>
      `Removed ${p.credits} Quinn ${p.credits === 1 ? 'credit' : 'credits'} ` +
      `(${p.reason === 'expire' ? 'expired' : p.reason}).`,
  }),

  'billing.disputed': define<{ stripeDisputeId: string }>({
    subjectType: 'org',
    describe: (p) => `A card payment was disputed (${p.stripeDisputeId}). The account is flagged.`,
  }),
} as const;

export type EventVerb = keyof typeof eventCatalog;

/** The payload type for a given verb. */
export type PayloadOf<V extends EventVerb> =
  (typeof eventCatalog)[V] extends EventDefinition<infer P> ? P : never;
