/**
 * Home, once setup is done: what needs someone today.
 *
 * Until the essentials are in, home is the setup checklist (`Onboarding.tsx`),
 * because nothing else works well without them. After that, a checklist with
 * every box ticked is the wrong first screen for someone opening HaulQ every
 * morning, so home becomes this: the short list of things waiting on a
 * person, each linking to where it gets done. Setup moves to the Account menu
 * (`/setup`), still one click away for the optional steps.
 *
 * Nothing here is computed for this page. Each list is something another
 * screen already shows — pending rate confirmations (Proposals), paperwork
 * with no load (the Documents inbox), Insights' "needs attention" queue,
 * Autopilot's approvals — gathered where they're seen first. Each section
 * shows only to roles that can act on it, and only when it has something in
 * it.
 *
 * Looks: each section is a summary card (an icon, the count in orange, what
 * it is, one link to where it gets done) with its first few rows under it.
 * Rounded and soft, after the mockup J's boss drew, like Quinn; the rest of
 * the app stays square.
 */

import {
  canDispatch,
  canReviewOutbound,
  formatCents,
  isOfficeRole,
  proposalLane,
  useDocumentCounts,
  useInsights,
  useLoadProposals,
  usePendingApprovalCount,
} from '@haulq/client';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { useOrgs, useSession } from '../components/AuthGate.tsx';
import { QuinnHomeButton } from '../components/QuinnHomeButton.tsx';
import { QuinnNudges, useQuinnNudges } from '../components/QuinnNudges.tsx';
import { useQuinnBalance } from '../lib/quinn.ts';
import { Empty, ErrorNote, useDocumentTitle } from '../components/ui.tsx';
import { request, type OnboardingStatus } from '../lib/api.ts';
import { pretty, type Load } from './Loads.tsx';
import { OnboardingScreen } from './Onboarding.tsx';

/** How many rows a section shows before pointing at the full list. */
const VISIBLE = 5;

/** `/`: setup until the essentials are in, then Today. Drivers keep what they had. */
export function HomeScreen() {
  const session = useSession();
  const orgs = useOrgs();
  const role = orgs.data?.items.find((o) => o.id === session?.orgId)?.role;
  // Same query key as `OnboardingScreen`, so the switch costs no second fetch.
  const status = useQuery({
    queryKey: ['onboarding'],
    queryFn: () => request<OnboardingStatus>('/v1/onboarding'),
    enabled: isOfficeRole(role),
  });

  if (!isOfficeRole(role) || status.isError) return <OnboardingScreen />;
  if (!status.data) return <p className="text-mute">Loading…</p>;
  if (!status.data.ready) return <OnboardingScreen />;
  const optionalLeft = status.data.steps.filter((s) => !s.required && !s.done).length;
  return <TodayScreen role={role} optionalLeft={optionalLeft} />;
}

interface Row {
  key: string;
  text: ReactNode;
  link: ReactNode;
}

const CARD = 'overflow-hidden rounded-2xl border border-line/70 bg-white shadow-[0_1px_3px_rgba(15,46,78,0.06),0_8px_24px_-12px_rgba(15,46,78,0.12)]';

/**
 * One summary card. `count` is left out for a card that is a way in rather
 * than a list (Review receivables). `rows` (optional) shows the first few
 * under the summary.
 */
function SummaryCard({
  icon,
  count,
  title,
  description,
  action,
  rows = [],
  tone = 'brand',
}: {
  icon: ReactNode;
  count?: number;
  title: string;
  description: string;
  action: ReactNode;
  rows?: Row[];
  tone?: 'brand' | 'bad';
}) {
  return (
    <section className={CARD} aria-label={title}>
      <div className="flex flex-wrap items-start gap-x-4 gap-y-3 p-5 sm:flex-nowrap sm:items-center sm:gap-x-5">
        <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl sm:h-12 sm:w-12 bg-wash text-ink" aria-hidden>
          {icon}
        </span>
        <div className="min-w-0 flex-1 sm:border-l sm:border-line sm:pl-5">
          {count !== undefined && (
            <p className={`num font-display text-4xl leading-none font-semibold ${tone === 'bad' ? 'text-bad' : 'text-brand'}`}>
              {count}
            </p>
          )}
          <h2 className={`${count !== undefined ? 'mt-1 text-base sm:text-lg' : 'text-xl sm:text-2xl'} text-ink`}>{title}</h2>
          <p className="mt-0.5 text-sm text-slate">{description}</p>
        </div>
        <span className="w-full shrink-0 sm:w-auto">{action}</span>
      </div>
      {rows.length > 0 && (
        <ul className="divide-y divide-line/70 border-t border-line/70 bg-wash/40 px-5">
          {rows.slice(0, VISIBLE).map((row) => (
            <li key={row.key} className="flex items-center justify-between gap-3 py-2.5 text-sm">
              <span className="min-w-0">{row.text}</span>
              <span className="shrink-0">{row.link}</span>
            </li>
          ))}
          {rows.length > VISIBLE && (
            <li className="py-2.5 text-xs text-mute">and {rows.length - VISIBLE} more</li>
          )}
        </ul>
      )}
    </section>
  );
}

/** The card's one way through: "Create invoices →". */
function CardLink({ to, search, children }: { to: string; search?: Record<string, string>; children: ReactNode }) {
  return (
    <Link
      {...({ to, search } as unknown as { to: '/' })}
      className="group inline-flex items-center gap-1.5 text-sm font-semibold whitespace-nowrap text-ink hover:text-brand"
    >
      {children}
      <span aria-hidden className="text-brand transition group-hover:translate-x-0.5">
        →
      </span>
    </Link>
  );
}

function greeting(now = new Date()): string {
  const h = now.getHours();
  return h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
}

const linkClass =
  'inline-flex items-center rounded-full border border-line bg-white px-3 py-1 text-xs font-medium text-ink transition hover:border-ink/30';

export function TodayScreen({ role, optionalLeft }: { role: string | undefined; optionalLeft: number }) {
  useDocumentTitle('Today');
  const dispatch = canDispatch(role);
  const money = isOfficeRole(role);
  const approvals = canReviewOutbound(role);

  const proposals = useLoadProposals('pending', { enabled: dispatch, refetchMs: 60_000 });
  const documents = useDocumentCounts({ enabled: dispatch });
  const insights = useInsights(30);
  const pendingApprovals = usePendingApprovalCount({ enabled: approvals });
  // Same gate as the floating button: Quinn is on for this account and the role is an office one.
  const quinn = useQuinnBalance({ role, active: true });
  const showQuinn = Boolean(quinn.data) && money;
  const nudges = useQuinnNudges(showQuinn);
  // Loads on their way that nobody is running yet. In transit is included: a
  // load can get there through a check-in link with no driver on record.
  const open = useQuery({
    queryKey: ['loads', 'open-unassigned'],
    queryFn: () => request<{ items: Load[] }>('/v1/loads?status=booked,dispatched,in_transit&limit=100'),
    enabled: dispatch,
  });

  const proposalRows: Row[] = (proposals.data ?? []).map((p) => ({
    key: p.id,
    text: (
      <>
        <span className="font-medium">{p.load.brokerName ?? p.filename ?? 'Rate confirmation'}</span>
        <span className="text-slate">
          {' · '}
          {proposalLane(p.load)}
          {p.load.rateAmount !== undefined ? ` · ${formatCents(p.load.rateAmount)}` : ''}
        </span>
      </>
    ),
    link: (
      <Link to="/proposals/$proposalId" params={{ proposalId: p.id }} className={linkClass}>
        Review
      </Link>
    ),
  }));

  const unattached = documents.data?.unattached ?? 0;
  // Pending rate confirmations are unattached documents too; count the rest
  // here so the same file isn't listed twice.
  const otherPaperwork = Math.max(0, unattached - proposalRows.length);

  const unassignedRows: Row[] = (open.data?.items ?? [])
    .filter((l) => !l.truckId || !l.driverId)
    .map((l) => {
      const missing = !l.truckId && !l.driverId ? 'no truck or driver' : !l.truckId ? 'no truck' : 'no driver';
      const first = l.stops.find((s) => s.type === 'pickup');
      const last = [...l.stops].reverse().find((s) => s.type === 'delivery');
      return {
        key: l.id,
        text: (
          <>
            <span className="num font-medium">Load {l.reference}</span>
            <span className="text-slate">
              {' '}
              {pretty(l.status)}, {first ? `${first.city}, ${first.state}` : '—'} → {last ? `${last.city}, ${last.state}` : '—'}
            </span>{' '}
            <span className="text-warn">{missing}</span>
          </>
        ),
        link: (
          <Link to="/loads/$loadId" params={{ loadId: l.id }} className={linkClass}>
            Assign
          </Link>
        ),
      };
    });

  const queue = money ? insights.data?.actionQueue : undefined;
  const notInvoicedRows: Row[] = (queue?.deliveredNotInvoiced ?? [])
    .slice()
    .sort((a, b) => b.daysSinceDelivered - a.daysSinceDelivered)
    .map((row) => ({
      key: row.loadId,
      text: (
        <>
          <span className="num font-medium">Load {row.reference}</span>
          <span className="text-slate">
            {row.brokerName ? ` · ${row.brokerName}` : ''} · delivered {row.daysSinceDelivered} days ago
          </span>
        </>
      ),
      link: (
        <Link to="/loads/$loadId" params={{ loadId: row.loadId }} className={linkClass}>
          Invoice it
        </Link>
      ),
    }));

  const overdueRows: Row[] = (queue?.overdueInvoices ?? [])
    .slice()
    .sort((a, b) => b.daysOverdue - a.daysOverdue)
    .map((row) => ({
      key: row.invoiceId,
      text: (
        <>
          <span className="num font-medium">Invoice {row.reference}</span>
          <span className="text-slate">
            {' '}
            · load {row.loadReference}
            {row.brokerName ? ` · ${row.brokerName}` : ''} · {formatCents(row.owedCents ?? row.totalCents)}
            {row.owedCents !== undefined && row.owedCents < row.totalCents
              ? ` still owed of ${formatCents(row.totalCents)}`
              : ''}
          </span>{' '}
          <span className="text-bad">{row.daysOverdue} days past due</span>
        </>
      ),
      link: (
        <Link to="/pay" search={{ invoice: row.invoiceId }} className={linkClass}>
          Open
        </Link>
      ),
    }));

  const waitingApprovals = approvals ? (pendingApprovals.data ?? 0) : 0;

  const loading = (dispatch && (proposals.isLoading || open.isLoading)) || (money && insights.isLoading);
  const nothing =
    !loading &&
    nudges.length === 0 &&
    proposalRows.length + otherPaperwork + unassignedRows.length + notInvoicedRows.length + overdueRows.length + waitingApprovals === 0;

  const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

  return (
    <div className="mx-auto max-w-4xl space-y-5">
      <div>
        <p className="text-lg text-slate">{greeting()}</p>
        <div className="flex items-center justify-between gap-4">
          <h1 className="text-5xl leading-tight">Today</h1>
          {showQuinn && <QuinnHomeButton count={nudges.length} />}
        </div>
        <div className="mt-1 flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
          <p className="max-w-prose text-slate">What is waiting on someone, each linked to where it gets done.</p>
          {optionalLeft > 0 && (
            <Link to="/setup" className="text-sm text-brand underline">
              {optionalLeft} optional setup {optionalLeft === 1 ? 'step' : 'steps'} left
            </Link>
          )}
        </div>
      </div>

      <ErrorNote error={proposals.error ?? open.error ?? insights.error} />
      {loading && <Empty>Loading…</Empty>}

      <QuinnNudges nudges={nudges} />

      {waitingApprovals > 0 && (
        <SummaryCard
          icon={<SparkIcon />}
          count={waitingApprovals}
          title={plural(waitingApprovals, 'message waiting for approval', 'messages waiting for approval')}
          description="Autopilot drafted them; nothing goes out until you say so."
          action={<CardLink to="/autopilot">Review</CardLink>}
        />
      )}

      {proposalRows.length > 0 && (
        <SummaryCard
          icon={<InboxIcon />}
          count={proposalRows.length}
          title={plural(proposalRows.length, 'rate confirmation ready', 'rate confirmations ready')}
          description="Read from your inbox and ready to become loads."
          action={<CardLink to="/proposals">Review them</CardLink>}
          rows={proposalRows}
        />
      )}

      {unassignedRows.length > 0 && (
        <SummaryCard
          icon={<TruckIcon />}
          count={unassignedRows.length}
          title="Loads nobody is running yet"
          description="Booked or moving with no truck or driver on record."
          action={<CardLink to="/loads">Open loads</CardLink>}
          rows={unassignedRows}
        />
      )}

      {notInvoicedRows.length > 0 && (
        <SummaryCard
          icon={<InvoiceIcon />}
          count={notInvoicedRows.length}
          title="Delivered, not invoiced"
          description="Loads are delivered and ready for invoicing."
          action={<CardLink to="/insights">Create invoices</CardLink>}
          rows={notInvoicedRows}
        />
      )}

      {overdueRows.length > 0 && (
        <SummaryCard
          icon={<ClockIcon />}
          count={overdueRows.length}
          tone="bad"
          title="Overdue invoices"
          description="Past their due date with money still owed."
          action={<CardLink to="/pay" search={{ status: 'sent' }}>Chase payment</CardLink>}
          rows={overdueRows}
        />
      )}

      {otherPaperwork > 0 && (
        <SummaryCard
          icon={<FileIcon />}
          count={otherPaperwork}
          title={plural(otherPaperwork, 'unassigned document', 'unassigned documents')}
          description={`${otherPaperwork} ${plural(otherPaperwork, 'document isn’t', 'documents aren’t')} on a load yet.`}
          action={<CardLink to="/documents">Assign documents</CardLink>}
        />
      )}

      {money && (
        <SummaryCard
          icon={<ChartIcon />}
          title="Review receivables"
          description="See open invoices, aging and next actions."
          action={<CardLink to="/pay">Open receivables</CardLink>}
        />
      )}

      {nothing && (
        <section className={`${CARD} p-5`}>
          <Empty>Nothing needs you right now. New rate confirmations, unassigned loads and late invoices will show up here.</Empty>
        </section>
      )}
    </div>
  );
}

// Line icons, 24px, drawn in the card's ink.
function Svg({ children }: { children: ReactNode }) {
  return (
    <svg viewBox="0 0 24 24" className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
      {children}
    </svg>
  );
}
const InvoiceIcon = () => (
  <Svg>
    <path d="M7 3h7l4 4v14H7z" />
    <path d="M14 3v4h4M10 11h5M10 14.5h5M10 18h3" />
  </Svg>
);
const FileIcon = () => (
  <Svg>
    <path d="M7 3h7l4 4v14H7z" />
    <path d="M14 3v4h4" />
  </Svg>
);
const ChartIcon = () => (
  <Svg>
    <path d="M6 19v-4M10.5 19v-7M15 19v-10M19.5 19V5" />
  </Svg>
);
const TruckIcon = () => (
  <Svg>
    <path d="M3 6h11v10H3zM14 9h4l3 3.5V16h-7" />
    <circle cx="7" cy="17.5" r="1.8" />
    <circle cx="17" cy="17.5" r="1.8" />
  </Svg>
);
const ClockIcon = () => (
  <Svg>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 7.5V12l3 2" />
  </Svg>
);
const InboxIcon = () => (
  <Svg>
    <path d="M4 13l2.5-8h11L20 13v6H4z" />
    <path d="M4 13h4.5l1 2h5l1-2H20" />
  </Svg>
);
const SparkIcon = () => (
  <Svg>
    <path d="M12 3.5l1.8 5.2 5.2 1.8-5.2 1.8L12 17.5l-1.8-5.2L5 10.5l5.2-1.8z" />
  </Svg>
);
