/**
 * App shell.
 *
 * Code-based routes rather than TanStack's file-based ones: file routing needs
 * a codegen step in the build, and six screens do not justify a generated file
 * that has to stay in sync.
 */

import { ApiClientProvider } from '@haulq/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  useRouterState,
} from '@tanstack/react-router';
import { StrictMode } from 'react';
import { INVOICE_STATUSES, LOAD_STATUSES, type InvoiceStatus, type LoadStatus } from '@haulq/contracts';
import { createRoot } from 'react-dom/client';
import { AuthGate } from './components/AuthGate.tsx';
import { Shell } from './components/Shell.tsx';
import { ToastProvider } from './components/ui.tsx';
import { apiClient } from './lib/api.ts';
import { AutopilotScreen } from './routes/Autopilot.tsx';
import { DeleteAccountScreen } from './routes/DeleteAccount.tsx';
import { DocumentsScreen } from './routes/Documents.tsx';
import { DriversScreen } from './routes/Drivers.tsx';
import { ImportScreen } from './routes/Import.tsx';
import { IntegrationsScreen } from './routes/Integrations.tsx';
import { InviteScreen } from './routes/Invite.tsx';
import { InsightsScreen } from './routes/Insights.tsx';
import { LoadDetailScreen } from './routes/LoadDetail.tsx';
import { LoadsScreen } from './routes/Loads.tsx';
import { MembersScreen } from './routes/Members.tsx';
import { OnboardingScreen } from './routes/Onboarding.tsx';
import { PayScreen } from './routes/Pay.tsx';
import { ProfileScreen } from './routes/Profile.tsx';
import { ProposalReviewScreen } from './routes/ProposalReview.tsx';
import { ProposalsScreen } from './routes/Proposals.tsx';
import { QuinnScreen } from './routes/Quinn.tsx';
import { TimelineScreen } from './routes/Timeline.tsx';
import { HomeScreen } from './routes/Today.tsx';
import { TrackScreen } from './routes/Track.tsx';
import { TrucksScreen } from './routes/Trucks.tsx';
import './styles.css';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // Cab connectivity is intermittent. A phone that just regained signal
      // should show cached data rather than a burst of requests and a spinner.
      staleTime: 15_000,
      retry: 1,
      // A dispatcher leaves this open in a tab all day. Coming back to it
      // should show the document that arrived or the load that delivered
      // meanwhile, not what was true when they left. Only the current
      // screen's queries refetch, and only once they're past `staleTime`.
      refetchOnWindowFocus: true,
    },
  },
});

/**
 * The frame, except where there is no frame yet.
 *
 * `Shell` is chrome for someone already inside a carrier — it shows the nav and
 * falls back to the account picker when no carrier is selected. An invitation is
 * opened by someone who is in neither state, so wrapping it would hand them the
 * picker instead of the invitation they clicked.
 *
 * Kept as a pathname check rather than a second route tree: one screen does not
 * justify a layout hierarchy, and this is the only place that has to know.
 *
 * `/track/` joins it for the same reason: a broker watching a load has no
 * carrier nav to show and, per `AuthGate.tsx`'s `PUBLIC_PREFIXES`, no account
 * to show it to.
 *
 * `/delete-account` joins it too, but for a different reason than the other
 * two: it needs no org context at all — it deletes the signed-in *person*,
 * not anything org-scoped — and it's reached from the driver app's own
 * `DeleteAccountLink` as a bare external link, where forcing an org pick
 * first would be a pointless extra step in front of an action that has
 * nothing to do with any one carrier.
 */
const CHROMELESS = ['/invite/', '/track/', '/delete-account'];

function RootLayout() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  if (CHROMELESS.some((p) => pathname.startsWith(p))) return <Outlet />;
  return (
    <Shell>
      <Outlet />
    </Shell>
  );
}

const rootRoute = createRootRoute({ component: RootLayout });

/**
 * A list's filter lives in the URL, so Back from a load returns to the same
 * filtered list, a refresh keeps it, and a filtered view can be sent to
 * someone. Defaults are left out, so a plain `/loads` stays plain, and
 * anything unrecognised is dropped rather than sent to the API.
 */
function oneOf<T extends string>(allowed: readonly T[], value: unknown): T | undefined {
  return allowed.includes(value as T) ? (value as T) : undefined;
}
function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}
type LoadsSearch = { status?: LoadStatus | undefined; q?: string | undefined };
/** `invoice` opens that invoice's detail; `newFor` opens the generate form with that load chosen. Both come from a load's page. */
type PaySearch = { status?: InvoiceStatus | undefined; invoice?: string | undefined; newFor?: string | undefined };
type DocumentsSearch = { view?: 'all' | undefined };

// Declared one by one rather than mapped over an array: TanStack infers the
// route tree's types from these literals, and a `.map()` widens `path` to
// `string`, which silently turns every typed `<Link to>` into an error.
const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  // Setup until the essentials are in, then the Today list. See Today.tsx.
  component: HomeScreen,
});
const setupRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/setup',
  component: OnboardingScreen,
});
const profileRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/profile',
  component: ProfileScreen,
});
const trucksRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/trucks',
  component: TrucksScreen,
});
const insightsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/insights',
  component: InsightsScreen,
});
const loadsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/loads',
  validateSearch: (search: Record<string, unknown>): LoadsSearch => ({
    status: oneOf(LOAD_STATUSES, search['status']),
    q: text(search['q']),
  }),
  component: LoadsScreen,
});
const loadDetailRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/loads/$loadId',
  component: LoadDetailScreen,
});
const documentsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/documents',
  validateSearch: (search: Record<string, unknown>): DocumentsSearch => ({
    view: oneOf(['all'] as const, search['view']),
  }),
  component: DocumentsScreen,
});
const payRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/pay',
  validateSearch: (search: Record<string, unknown>): PaySearch => ({
    status: oneOf(INVOICE_STATUSES, search['status']),
    invoice: text(search['invoice']),
    newFor: text(search['newFor']),
  }),
  component: PayScreen,
});
const driversRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/drivers',
  component: DriversScreen,
});
const membersRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/members',
  component: MembersScreen,
});
const importRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/import',
  component: ImportScreen,
});
const timelineRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/timeline',
  component: TimelineScreen,
});
const inviteRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/invite/$token',
  component: InviteScreen,
});
const trackRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/track/$token',
  component: TrackScreen,
});
const integrationsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/integrations',
  component: IntegrationsScreen,
});
const autopilotRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/autopilot',
  component: AutopilotScreen,
});
const proposalsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/proposals',
  component: ProposalsScreen,
});
const proposalReviewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/proposals/$proposalId',
  component: ProposalReviewScreen,
});
const quinnRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/quinn',
  component: QuinnScreen,
});
const deleteAccountRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/delete-account',
  component: DeleteAccountScreen,
});

const routeTree = rootRoute.addChildren([
  indexRoute,
  setupRoute,
  profileRoute,
  trucksRoute,
  loadsRoute,
  loadDetailRoute,
  insightsRoute,
  documentsRoute,
  payRoute,
  driversRoute,
  membersRoute,
  importRoute,
  timelineRoute,
  inviteRoute,
  trackRoute,
  integrationsRoute,
  autopilotRoute,
  proposalsRoute,
  proposalReviewRoute,
  quinnRoute,
  deleteAccountRoute,
]);

const router = createRouter({ routeTree });

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}

const root = document.getElementById('root');
if (!root) throw new Error('#root missing from index.html');

createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      {/* AuthGate is outside the router: with Clerk configured, an
          unauthenticated visitor sees the sign-in screen rather than a route. */}
      <AuthGate>
        {/* The shared hooks in @haulq/client read the API client from context. */}
        <ApiClientProvider client={apiClient}>
          <ToastProvider>
            <RouterProvider router={router} />
          </ToastProvider>
        </ApiClientProvider>
      </AuthGate>
    </QueryClientProvider>
  </StrictMode>,
);
