/**
 * The frame: brand bar, navigation, and whichever sign-in the build uses.
 *
 * With a Clerk publishable key the dev bar disappears entirely and Clerk's
 * account menu takes its place. Without one it stays — striped, labelled, and
 * impossible to mistake for product chrome, because the worst outcome would be
 * someone demoing this and taking it for a real account switcher.
 */

import { canDispatch, canReviewOutbound, useDocumentCounts, usePendingApprovalCount, isOfficeRole } from '@haulq/client';
import { Link, useRouterState } from '@tanstack/react-router';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { readSession, request, writeSession } from '../lib/api.ts';
import { usingClerk } from '../lib/auth.ts';
import { useQuinnBalance } from '../lib/quinn.ts';
import { AccountMenu, OrgPicker, useOrgs, useSession } from './AuthGate.tsx';
import { Logo } from './Logo.tsx';
import { PlansScreen } from './PlansScreen.tsx';
import { QuinnLauncher } from './QuinnLauncher.tsx';
import { QuinnMascot } from './QuinnMascot.tsx';
import { ErrorNote } from './ui.tsx';

/** The seeded Quinn demo org (`seed-quinn-sample.ts`). Its header says it is sample data. */
const SAMPLE_ORG_SLUG = 'sample-trucking-co';

/**
 * Grouped, not one flat list.
 *
 * Twelve items in a single inline row is what was squashing the logo — every
 * flex sibling shrinks to fit `max-w-6xl`, the logo included, and there is no
 * way to make twelve field-labels plus a wordmark plus the account menu fit a
 * desktop-width row without something giving. Fewer things competing for that
 * row is the actual fix; "Setup" drops out entirely because the logo is now a
 * link home, the same convention nearly every app uses.
 *
 * The three groups are a frequency split, not a feature split: what gets
 * opened every day (PRIMARY), what gets opened when the fleet changes
 * (FLEET), and what gets opened once during onboarding or rarely after
 * (ACCOUNT).
 */
const PRIMARY_NAV = [
  { to: '/loads', label: 'Loads' },
  { to: '/insights', label: 'Insights' },
  { to: '/documents', label: 'Documents' },
  { to: '/pay', label: 'Pay' },
] as const;

/**
 * Autopilot is a daily action (approving what it drafted), so it sits in the
 * main row rather than under Account, but only for the roles that can act on
 * it, and with a count of what is waiting so the bar itself says when there is
 * something to do.
 */
const AUTOPILOT_NAV = { to: '/autopilot', label: 'Autopilot' } as const;

/** What a driver's nav keeps: their own loads and their paperwork. */
const DRIVER_NAV = new Set<string>(['/loads', '/documents']);

const FLEET_NAV = [
  { to: '/trucks', label: 'Trucks' },
  { to: '/drivers', label: 'Drivers' },
] as const;

const ACCOUNT_NAV = [
  { to: '/setup', label: 'Setup' },
  { to: '/profile', label: 'Carrier' },
  { to: '/members', label: 'People' },
  { to: '/import', label: 'Import' },
  { to: '/integrations', label: 'Integrations' },
  { to: '/timeline', label: 'Activity' },
] as const;

function DevSessionBar() {
  const session = useSession();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const orgs = useOrgs();

  /**
   * Start a session as a brand-new person.
   *
   * There is no "create user" endpoint — users arrive from Clerk. So this mints
   * a uuid locally and lets the dev authenticator vouch for it; the API creates
   * the row on first sight, exactly as it will when Clerk redirects a real
   * sign-up before the webhook lands.
   */
  const startFresh = () => {
    writeSession({ userId: crypto.randomUUID() });
    void queryClient.invalidateQueries();
  };

  const signUpCarrier = async () => {
    if (!session) return;
    setBusy(true);
    setError(null);
    try {
      const name = window.prompt('Carrier name', 'Prairie Freight LLC');
      if (!name) return;
      const res = await request<{ org: { id: string; name: string } }>('/v1/orgs', {
        body: { name, contactEmail: 'owner@example.com' },
      });
      writeSession({ ...session, orgId: res.org.id, orgName: res.org.name });
      await queryClient.invalidateQueries();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="hq-stripes border-b border-line bg-wash">
      <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-3 px-6 py-2">
        <span className="field-label text-brand">Dev session</span>

        {!session ? (
          <button className="hq-btn hq-btn-ghost" onClick={startFresh}>
            Start as a new person
          </button>
        ) : (
          <>
            <span className="num text-xs text-mute">
              {session.userId.slice(0, 8)}
            </span>

            {orgs.data && orgs.data.items.length > 0 ? (
              <select
                className="hq-input w-auto py-1 text-sm"
                value={session.orgId ?? ''}
                onChange={(e) => {
                  const picked = orgs.data.items.find((o) => o.id === e.target.value);
                  writeSession({
                    userId: session.userId,
                    orgId: picked?.id,
                    orgName: picked?.name,
                  });
                  void queryClient.invalidateQueries();
                }}
              >
                <option value="">No carrier selected</option>
                {orgs.data.items.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.name} — {o.role}
                  </option>
                ))}
              </select>
            ) : (
              <span className="text-xs text-mute">No carriers yet</span>
            )}

            <button className="hq-btn hq-btn-ghost" onClick={signUpCarrier} disabled={busy}>
              {busy ? 'Creating…' : 'New carrier'}
            </button>
            <button
              className="hq-btn hq-btn-ghost"
              onClick={() => {
                writeSession(null);
                void queryClient.invalidateQueries();
              }}
            >
              Sign out
            </button>
          </>
        )}

        {error && <span className="text-xs text-bad">{error}</span>}

        {/* `ml-auto` pushes this to the right on a wide row, but on a narrow one
            it fights flex-wrap and forces the bar wider than the viewport. The
            basis-full below md puts it on its own line instead. */}
        <span className="basis-full text-xs text-mute md:ml-auto md:basis-auto">
          Header-based auth. Clerk replaces this — see docs/clerk-setup.md.
        </span>
      </div>
    </div>
  );
}

/** The three-bar / cross toggle. Inline rather than a dependency for two icons. */
function MenuIcon({ open }: { open: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      className="h-5 w-5"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="square"
      aria-hidden
    >
      {open ? (
        <path d="M5 5l14 14M19 5L5 19" />
      ) : (
        <path d="M3 6h18M3 12h18M3 18h18" />
      )}
    </svg>
  );
}

/** One item in either the inline row or the mobile drawer. */
type NavItem = { to: string; label: string; badge?: number; icon?: ReactNode };

/**
 * Which nav a role gets. A driver sees their loads and their paperwork,
 * nothing account-wide: Insights, Pay, Activity, costs and people are the
 * office's, and the API refuses a driver on the money ones, so a link would
 * only lead to an error. Autopilot is added separately (it also needs a paid
 * account).
 */
export function navFor(role: string | undefined): { primary: NavItem[]; fleet: readonly NavItem[]; account: readonly NavItem[] } {
  const office = isOfficeRole(role);
  return {
    primary: office ? [...PRIMARY_NAV] : PRIMARY_NAV.filter((item) => DRIVER_NAV.has(item.to)),
    fleet: office ? FLEET_NAV : [],
    account: office ? ACCOUNT_NAV : [],
  };
}

function isActive(pathname: string, to: string): boolean {
  return pathname.startsWith(to);
}

/**
 * A grouped inline nav item — "Fleet", "Account" — click to open, click
 * outside or navigate to close. Local state and an outside-click listener
 * rather than native `<details>`: `<details>` does not close itself on an
 * outside click, which for a nav menu reads as stuck open, and the mobile
 * drawer right below already manages its own open state this same way, so
 * this stays consistent with it rather than introducing a second pattern.
 */
function NavDropdown({ label, items, pathname }: { label: string; items: readonly NavItem[]; pathname: string }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const active = items.some((item) => isActive(pathname, item.to));

  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onClick);
    return () => document.removeEventListener('mousedown', onClick);
  }, [open]);

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        className={`field-label flex items-center gap-1 border-b-2 px-3 py-2 ${
          active ? 'border-brand text-ink' : 'border-transparent text-mute hover:text-ink'
        }`}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {label}
        <svg viewBox="0 0 12 8" className="h-2.5 w-2.5" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden>
          <path d="M1.5 2l4.5 4 4.5-4" />
        </svg>
      </button>
      {open && (
        <div className="absolute left-0 top-full z-10 min-w-40 border border-line bg-white py-1 shadow-sm">
          {items.map((item) => {
            const itemActive = isActive(pathname, item.to);
            return (
              <Link
                key={item.to}
                to={item.to}
                className={`field-label block px-4 py-2 ${itemActive ? 'text-ink' : 'text-mute hover:text-ink'}`}
              >
                {item.label}
              </Link>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function Shell({ children }: { children: ReactNode }) {
  const session = useSession();
  const orgs = useOrgs();
  const queryClient = useQueryClient();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const [menuOpen, setMenuOpen] = useState(false);

  /**
   * The org this session is in, with its billing status — not just the id
   * `session.orgId` carries. `useOrgs` is already fetched for the dev bar's
   * picker above; reading the same query here costs nothing extra.
   */
  const currentOrg = orgs.data?.items.find((o) => o.id === session?.orgId);

  // Only where the screen can be used: the right role, and a paid account (an
  // unpaid one is shown the plans screen instead of anything in the nav).
  const showAutopilot = canReviewOutbound(currentOrg?.role) && currentOrg?.status === 'active';
  const pending = usePendingApprovalCount({ enabled: showAutopilot });
  // Paperwork no load claims yet, counted on Documents the way Autopilot
  // counts what waits for approval: a rate confirmation that arrived by email
  // shouldn't need someone to go looking. Owners and dispatchers, who can
  // attach it to a load or make one from it.
  const showDocumentsBadge = canDispatch(currentOrg?.role) && currentOrg?.status === 'active';
  const documentCounts = useDocumentCounts({ enabled: showDocumentsBadge, refetchMs: 60_000 });
  // In the nav only when the API has Quinn switched on.
  const quinn = useQuinnBalance({ role: currentOrg?.role, active: currentOrg?.status === 'active' });
  const showQuinn = Boolean(quinn.data) && isOfficeRole(currentOrg?.role);
  const sections = navFor(currentOrg?.role);
  const primaryNav: NavItem[] = [
    ...sections.primary.map((item) =>
      item.to === '/documents' && showDocumentsBadge ? { ...item, badge: documentCounts.data?.unattached ?? 0 } : item,
    ),
    ...(showAutopilot ? [{ ...AUTOPILOT_NAV, badge: pending.data ?? 0 }] : []),
    // Quinn's face beside its name: the one nav item with a picture, kept small.
    ...(showQuinn ? [{ to: '/quinn', label: 'Quinn', icon: <QuinnMascot size="xxs" /> }] : []),
  ];
  const fleetNav = sections.fleet;
  const accountNav = sections.account;
  /** Every item, flattened: the mobile drawer has room for a flat list and nothing to gain from nesting it. */
  const allNav: NavItem[] = [...primaryNav, ...fleetNav, ...accountNav];

  /**
   * The saved org isn't one this login belongs to. That happens when a
   * different login signs in on the same browser, because sign-out doesn't
   * clear the saved org, or when a membership was removed. Without this the
   * `!currentOrg` branch below shows "Loading…" forever. A login with exactly
   * one org goes straight into it, which is then the Plans screen if the org
   * isn't paid. Otherwise the saved org is cleared and `OrgPicker` asks.
   * The mobile app's `SubscriptionGate` handles the same case.
   *
   * It decides from a fresh fetch, not the cached list. Right after "Create
   * a carrier account" the cache doesn't have the new org yet, and acting
   * on it would throw the person out of the org they just made.
   */
  const orgGone = Boolean(session?.orgId) && orgs.isSuccess && !currentOrg;
  const refetchOrgs = orgs.refetch;
  useEffect(() => {
    if (!orgGone) return;
    let cancelled = false;
    void refetchOrgs().then((res) => {
      const latest = readSession();
      if (cancelled || !res.isSuccess || !latest?.orgId) return;
      const items = res.data.items;
      if (items.some((o) => o.id === latest.orgId)) return;
      const only = items.length === 1 ? items[0] : undefined;
      writeSession(
        only
          ? { userId: latest.userId, orgId: only.id, orgName: only.name }
          : { userId: latest.userId },
      );
      void queryClient.invalidateQueries();
    });
    return () => {
      cancelled = true;
    };
  }, [orgGone, refetchOrgs, queryClient]);

  /**
   * Close on navigation.
   *
   * TanStack Router keeps the Shell mounted across a route change, so without
   * this the drawer stays open over the screen it just navigated to — which
   * reads as a broken tap on a phone.
   */
  useEffect(() => {
    setMenuOpen(false);
  }, [pathname]);

  const navLink = (item: NavItem, block: boolean) => {
    const active = isActive(pathname, item.to);
    return (
      <Link
        key={item.to}
        to={item.to}
        aria-current={active ? 'page' : undefined}
        className={
          block
            ? `field-label border-l-2 px-6 py-3 ${
                active ? 'border-brand text-ink' : 'border-transparent text-mute'
              }`
            : `field-label px-3 py-2 ${
                active
                  ? 'border-b-2 border-brand text-ink'
                  : 'border-b-2 border-transparent text-mute hover:text-ink'
              }`
        }
      >
        {item.icon ? (
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden className="inline-flex">{item.icon}</span>
            {item.label}
          </span>
        ) : (
          item.label
        )}
        {item.badge ? (
          <span className="num ml-1.5 bg-brand px-1.5 text-xs text-white" aria-label={`${item.badge} waiting`}>
            {item.badge}
          </span>
        ) : null}
      </Link>
    );
  };

  return (
    <div className="min-h-screen bg-white">
      {!usingClerk && <DevSessionBar />}

      <header className="border-b border-line">
        {/* `min-w-0` on the brand block is what actually stops the header
            stretching: a flex child defaults to min-width:auto, so a long
            carrier name refuses to shrink and pushes the row past the
            viewport, which is what produced the horizontal scroll. */}
        <div className="mx-auto flex max-w-6xl items-center gap-4 px-4 py-3 sm:px-6 sm:py-4 md:gap-6">
          <Link to="/" className="flex min-w-0 items-center gap-2">
            <Logo className="h-6 shrink-0 sm:h-7" />
            <span className="hq-slash h-4 w-px shrink-0" aria-hidden />
            <span className="field-label truncate text-mute">
              {session?.orgName ?? 'no carrier'}
            </span>
            {currentOrg?.slug === SAMPLE_ORG_SLUG && (
              <span className="field-label shrink-0 border border-line px-1.5 text-xs text-mute" title="This account is made-up sample data for demos.">
                Sample data
              </span>
            )}
          </Link>

          {/* Wide screens: the links inline, grouped — see the module note
              on PRIMARY_NAV for why this is three groups, not one flat row. */}
          <nav className="hidden items-center gap-1 md:flex">
            {primaryNav.map((item) => navLink(item, false))}
            {fleetNav.length > 0 && <NavDropdown label="Fleet" items={fleetNav} pathname={pathname} />}
            {accountNav.length > 0 && <NavDropdown label="Account" items={accountNav} pathname={pathname} />}
          </nav>

          <div className="ml-auto flex shrink-0 items-center gap-1">
            {/* Account deletion lives in AccountMenu's own dropdown now — see AuthGate.tsx. */}
            <AccountMenu />

            <button
              type="button"
              className="hq-btn hq-btn-ghost px-2 md:hidden"
              aria-label={menuOpen ? 'Close menu' : 'Open menu'}
              aria-expanded={menuOpen}
              aria-controls="hq-mobile-nav"
              onClick={() => setMenuOpen((v) => !v)}
            >
              <MenuIcon open={menuOpen} />
            </button>
          </div>
        </div>

        {/* Narrow screens: the same links, stacked. Rendered in the document
            rather than floated over it, so it pushes content down instead of
            covering it — no overlay to trap a tap behind. */}
        {menuOpen && (
          <nav
            id="hq-mobile-nav"
            className="flex flex-col border-t border-line py-2 md:hidden"
          >
            {allNav.map((item) => navLink(item, true))}
          </nav>
        )}
      </header>

      <main className={`mx-auto max-w-6xl px-4 py-6 sm:px-6 sm:py-8 ${showQuinn ? 'pb-24 sm:pb-24' : ''}`}>
        {!session?.orgId ? (
          <OrgPicker />
        ) : !currentOrg && orgs.isError ? (
          <div className="space-y-3">
            <ErrorNote error={orgs.error} />
            <button type="button" className="hq-btn hq-btn-ghost" onClick={() => void orgs.refetch()}>
              Try again
            </button>
          </div>
        ) : !currentOrg ? (
          // Covers both "still loading" and "just created, `orgs` hasn't
          // refetched yet" — either way this org's status is unknown, and
          // unknown must not read as paid. Only a positive `status ===
          // 'active'` below renders the real app; every other outcome,
          // including this one, blocks it.
          <p className="text-mute">Loading…</p>
        ) : currentOrg.status !== 'active' && currentOrg.role !== 'owner' ? (
          // Only an owner can subscribe (the checkout route requires it), so
          // showing plans to anyone else offers a button that can't work.
          // Same screen as the mobile app's `InactiveScreen`.
          <div className="mx-auto max-w-md space-y-4 py-10">
            <h1 className="text-2xl">Account not active</h1>
            <p className="text-slate">
              {currentOrg.name}'s HaulQ account isn't active right now. Check with your
              carrier's owner.
            </p>
            <button
              type="button"
              className="hq-btn hq-btn-ghost"
              disabled={orgs.isFetching}
              onClick={() => void orgs.refetch()}
            >
              {orgs.isFetching ? 'Checking…' : 'Check again'}
            </button>
          </div>
        ) : currentOrg.status !== 'active' ? (
          <PlansScreen pastDue={currentOrg.status === 'past_due'} />
        ) : (
          children
        )}
      </main>

      {/* Not on /quinn itself, which is the same conversation full screen. */}
      {showQuinn && currentOrg?.status === 'active' && !pathname.startsWith('/quinn') && <QuinnLauncher />}
    </div>
  );
}
