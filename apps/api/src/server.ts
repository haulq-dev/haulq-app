/**
 * The Fastify app.
 *
 * Built as a factory returning an unlistened instance so tests can drive it
 * with `app.inject()` and never bind a port.
 *
 * There are no business routes here yet, on purpose — this session scaffolds
 * Phase 0, it does not implement it. What exists is the shape every later route
 * plugs into: env validation, a database handle on the instance, CORS scoped to
 * the app origin, and a health check that actually checks something.
 */

import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import fastifySwagger from '@fastify/swagger';
import fastifySwaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
} from 'fastify-type-provider-zod';
import {
  closeDatabase,
  createDatabase,
  ping,
  R2ObjectStore,
  type Database,
  type ObjectStore,
} from '@haulq/db';
import type { Authenticator } from './auth/authenticator.ts';
import { ClerkAuthenticator } from './auth/clerk-authenticator.ts';
import { DevAuthenticator } from './auth/dev-authenticator.ts';
import type { BillingClient } from './billing/stripe.ts';
import type { Env } from './env.ts';
import type { Mailer } from './email/postmark.ts';
import { startDetentionScanRunner } from './exceptions/detention-runner.ts';
import { startStatusAdvanceRunner } from './track/status-advance-runner.ts';
import { startAutopilotRunner } from './autopilot/runner.ts';
import { startExceptionScanRunner } from './exceptions/runner.ts';
import { startMotiveSyncRunner } from './integrations/motive-sync-runner.ts';
import { startVerifyRecheckRunner } from './verify/recheck-runner.ts';
import { buildOutboxGroups } from './outbox/handlers.ts';
import { startOutboxRunner } from './outbox/runner.ts';
import { buildBilling, buildDocumentReader, buildGeocoder, buildMailer, buildMechanicSearchProvider, buildModelReader, buildPlacesProvider, buildRoutingProvider, buildPushSender, buildStorage, buildUnipileClient } from './runtime.ts';
import type { PushSender } from './push/sender.ts';
import { pushRoutes } from './routes/push.ts';
import type { ModelDocumentReader } from './documents/model-reader.ts';
import type { DocumentReader } from './documents/reader.ts';
import type { Geocoder, ReverseGeocoder } from './integrations/here-geocode.ts';
import type { PlacesProvider } from './integrations/here-places.ts';
import type { RoutingProvider } from './integrations/routing-provider.ts';
import type { UnipileClient } from './integrations/unipile.ts';
import type { MechanicSearchProvider } from './integrations/here-mechanics.ts';
import { requestContextPlugin } from './plugins/request-context.ts';
import { billingRoutes } from './routes/billing.ts';
import { brokerRoutes } from './routes/brokers.ts';
import { documentRoutes } from './routes/documents.ts';
import { loadProposalRoutes } from './routes/load-proposals.ts';
import { geocodeRoutes } from './routes/geocode.ts';
import { feasibilityRoutes } from './routes/feasibility.ts';
import { mechanicsRoutes } from './routes/mechanics.ts';
import { mailboxRoutes } from './routes/mailbox.ts';
import { nearbyStopsRoutes } from './routes/nearby-stops.ts';
import { outboundRoutes } from './routes/outbound.ts';
import { integrationRoutes } from './routes/integrations.ts';
import { appReturnRoutes } from './routes/app-return.ts';
import { driverRoutes } from './routes/drivers.ts';
import { importRoutes } from './routes/imports.ts';
import { insightsRoutes } from './routes/insights.ts';
import { loadRoutes } from './routes/loads.ts';
import { memberRoutes } from './routes/members.ts';
import { orgRoutes } from './routes/orgs.ts';
import { payRoutes } from './routes/pay.ts';
import { postmarkInboundRoutes } from './routes/postmark-inbound.ts';
import { unipileInboundRoutes } from './routes/unipile-inbound.ts';
import { timelineRoutes } from './routes/timeline.ts';
import { trackRoutes } from './routes/track.ts';
import { usageRoutes } from './routes/usage.ts';
import { webhookRoutes } from './routes/webhooks.ts';
import { truckRoutes } from './routes/trucks.ts';
import { quinnRoutes } from './routes/quinn.ts';
import { quinnAdminRoutes } from './routes/quinn-admin.ts';
import { createQuinnModelClient, type QuinnModelClient } from './quinn/client.ts';
import { startQuinnHoldSweeper } from './quinn/hold-sweeper.ts';
import { startQuinnDigestLoop } from './quinn/digest-loop.ts';

declare module 'fastify' {
  interface FastifyInstance {
    db: Database;
    env: Env;
    storage: ObjectStore;
    /** Reads a document's text. The pipeline uses it; the routes that re-read one on demand use it too. */
    documentReader: DocumentReader;
    /** Undefined without `ANTHROPIC_API_KEY` — see `documents/model-reader.ts`. */
    modelReader: ModelDocumentReader | undefined;
    /** Undefined until `HERE_API_KEY` is set — see `runtime.ts`'s `buildRoutingProvider`. */
    routingProvider: RoutingProvider | undefined;
    /** Same gate as `routingProvider` — see `runtime.ts`'s `buildGeocoder`. */
    geocoder: Geocoder | undefined;
    /** Same underlying HERE account as `geocoder`, decorated separately — see `here-geocode.ts`'s module note. */
    reverseGeocoder: ReverseGeocoder | undefined;
    /** Same gate as `routingProvider`/`geocoder` — see `runtime.ts`'s `buildPlacesProvider`. */
    placesProvider: PlacesProvider | undefined;
    /** Undefined until `HERE_API_KEY` is set — see `runtime.ts`'s `buildMechanicSearchProvider`. */
    mechanicSearchProvider: MechanicSearchProvider | undefined;
    /** Undefined until `UNIPILE_API_KEY` and `UNIPILE_DSN` are set — see `runtime.ts`'s `buildUnipileClient`. */
    unipileClient: UnipileClient | undefined;
    /** Undefined until the `APNS_*` key is set — see `runtime.ts`'s `buildPushSender`. */
    pushSender: PushSender | undefined;
    /** Undefined until `STRIPE_SECRET_KEY` and `STRIPE_PRICE_CARRIER_MONTHLY` are set — see `runtime.ts`'s `buildBilling`. */
    billing: BillingClient | undefined;
    /** Set only when `QUINN_ENABLED`. */
    quinnClient: QuinnModelClient | undefined;
  }
}

export interface BuildOptions {
  /**
   * Override object storage. Tests inject an in-memory store. Left unset, the
   * server picks R2 when the `R2_*` variables are present and the local
   * filesystem when they are not — see `buildStorage`.
   */
  storage?: ObjectStore;

  /**
   * Override the authenticator. Tests inject a fake; production will inject
   * Clerk. Defaults to the dev stub, which refuses to construct outside
   * development.
   */
  authenticator?: Authenticator;

  /**
   * Override the mailer. Tests inject a recorder. Left unset, the server sends
   * through Postmark when a token is configured and logs when it is not.
   */
  mailer?: Mailer;

  /**
   * Override the document reader. Tests inject a fake. Left unset this is the
   * text-layer reader, which handles digital PDFs at no cost and declines
   * everything else — see `documents/reader.ts` for why that is the production
   * default and not a placeholder.
   */
  reader?: DocumentReader;

  /**
   * Override the model pass. Tests inject a fake or leave it unset. Left
   * unset in production this is Anthropic when `ANTHROPIC_API_KEY` is
   * configured, and no model pass at all when it is not — see
   * `documents/model-reader.ts`.
   */
  modelReader?: ModelDocumentReader | undefined;

  /**
   * Override the routing provider. Tests inject a fake so 3a's feasibility
   * route can be exercised end to end with no HERE account — see the note at
   * the top of `here.ts`. Left unset, the server picks HERE when
   * `HERE_API_KEY` is configured, and no provider at all when it is not.
   */
  routingProvider?: RoutingProvider | undefined;

  /**
   * Override the geocoder. Same reasoning as `routingProvider` above — tests
   * inject a fake so the geocode route can be exercised with no HERE
   * account. Left unset, the server picks HERE when `HERE_API_KEY` is
   * configured, and no geocoder at all when it is not.
   */
  geocoder?: Geocoder | undefined;

  /**
   * Override the reverse geocoder used to resolve a truck's city/state from
   * a check-in position ping. Same reasoning as `geocoder` above. Left
   * unset, defaults to whatever `geocoder` resolved to — in production
   * that's the same `HereGeocoder` instance, since it answers both.
   */
  reverseGeocoder?: ReverseGeocoder | undefined;

  /**
   * Override the places provider. Same reasoning as `routingProvider` above
   * — tests inject a fake so the nearby-stops route can be exercised with
   * no HERE account. Left unset, the server picks HERE when `HERE_API_KEY`
   * is configured, and no provider at all when it is not.
   */
  placesProvider?: PlacesProvider | undefined;

  /**
   * Override the mechanic search provider. Same reasoning as `placesProvider`
   * above — tests inject a fake so the nearby-mechanics route can be
   * exercised with no HERE account. Left unset, the server picks HERE when
   * `HERE_API_KEY` is configured, and no provider at all when it is not.
   */
  mechanicSearchProvider?: MechanicSearchProvider | undefined;

  /**
   * Override the Unipile client. Tests inject a fake so `mailbox.ts` and
   * `unipile-inbound.ts` can be exercised with no Unipile account. Left
   * unset, the server picks Unipile when `UNIPILE_API_KEY` and
   * `UNIPILE_DSN` are configured, and no client at all when they are not.
   */
  unipileClient?: UnipileClient | undefined;

  /**
   * Override the push sender. Tests inject `FakePushSender`. Left unset, APNs
   * when its key is configured, and no push at all when it is not.
   */
  pushSender?: PushSender | undefined;

  /**
   * Override billing. Tests inject a fake Stripe client. Left unset, the
   * server builds one when `STRIPE_SECRET_KEY` and
   * `STRIPE_PRICE_CARRIER_MONTHLY` are configured, and none at all when
   * they are not — see `runtime.ts`'s `buildBilling`.
   */
  billing?: BillingClient | undefined;

  /**
   * Override Quinn's Claude client. Tests inject a stub so no test calls the
   * real API. Left unset, the server builds the real one when
   * `QUINN_ENABLED` is on (credentials are read on first use).
   */
  quinnClient?: QuinnModelClient | undefined;
}

/**
 * Pick an authenticator from configuration.
 *
 * The DevAuthenticator's own constructor refuses to run in production, so a
 * deployment that forgets to set AUTH_PROVIDER=clerk fails to boot rather than
 * serving header-trusting auth to the internet.
 */
function buildAuthenticator(env: Env, db: Database) {
  if (env.AUTH_PROVIDER === 'clerk') {
    if (!env.CLERK_SECRET_KEY) {
      throw new Error('AUTH_PROVIDER=clerk requires CLERK_SECRET_KEY.');
    }
    return new ClerkAuthenticator({ db, secretKey: env.CLERK_SECRET_KEY });
  }
  return new DevAuthenticator(env.NODE_ENV, db);
}

export async function buildServer(
  env: Env,
  options: BuildOptions = {},
): Promise<FastifyInstance> {
  const app = Fastify({
    logger: { level: env.LOG_LEVEL },
    // Render terminates TLS upstream; without this every logged client IP is
    // the proxy's, which makes the event log's ip_address column useless.
    trustProxy: true,
    disableRequestLogging: env.NODE_ENV === 'production',
  });

  const db = createDatabase({
    url: env.DATABASE_URL,
    debug: env.NODE_ENV === 'development',
  });

  // Graceful shutdown. Fastify closing without draining the pool leaves
  // connections for Postgres to time out, which on a small instance is a real
  // ceiling — and in tests it hangs the runner on an open handle.
  app.addHook('onClose', async () => {
    await closeDatabase(db);
  });

  app.decorate('db', db);
  app.decorate('env', env);
  app.decorate(
    'authenticator',
    options.authenticator ?? buildAuthenticator(env, db),
  );
  const storage = options.storage ?? buildStorage(env, app.log);
  app.decorate('storage', storage);

  // R2 holds HTTP sockets open. Same reasoning as the database pool above: a
  // process that exits without releasing them leaves the runner hanging on an
  // open handle, which reads like a deadlock in whatever was under test.
  app.addHook('onClose', async () => {
    if (storage instanceof R2ObjectStore) storage.destroy();
  });

  const mailer = options.mailer ?? buildMailer(env, app.log);
  const reader = options.reader ?? buildDocumentReader(env, app.log);
  const modelReader = options.modelReader ?? buildModelReader(env, app.log);
  app.decorate('documentReader', reader);
  app.decorate('modelReader', modelReader);
  app.decorate('routingProvider', options.routingProvider ?? buildRoutingProvider(env, app.log));
  // One call, two decorations — see `runtime.ts`'s `buildGeocoder` note on
  // why this must not call it twice.
  const hereGeocoder = buildGeocoder(env, app.log);
  app.decorate('geocoder', options.geocoder ?? hereGeocoder);
  app.decorate('reverseGeocoder', options.reverseGeocoder ?? hereGeocoder);
  app.decorate('placesProvider', options.placesProvider ?? buildPlacesProvider(env, app.log));
  app.decorate('mechanicSearchProvider', options.mechanicSearchProvider ?? buildMechanicSearchProvider(env, app.log));
  app.decorate('unipileClient', options.unipileClient ?? buildUnipileClient(env, app.log));
  app.decorate('billing', options.billing ?? buildBilling(env, app.log));
  const pushSender = 'pushSender' in options ? options.pushSender : buildPushSender(env, app.log);
  app.decorate('pushSender', pushSender);
  app.decorate('quinnClient', env.QUINN_ENABLED ? (options.quinnClient ?? createQuinnModelClient()) : undefined);
  if (env.QUINN_ENABLED) startQuinnHoldSweeper(app);
  if (env.QUINN_DIGEST_ENABLED) {
    const digest = startQuinnDigestLoop({
      db,
      client: app.quinnClient ?? options.quinnClient ?? createQuinnModelClient(),
      mailer,
      webOrigin: env.WEB_ORIGIN,
      log: app.log,
      onlyOrgs: env.QUINN_ORGS,
    });
    app.addHook('onClose', () => digest.stop());
  }

  startOutboxRunner(app, {
    groups: buildOutboxGroups({
      mailer,
      push: pushSender,
      webOrigin: env.WEB_ORIGIN,
      db,
      storage,
      reader,
      modelReader,
      loadProposalsPerDay: env.LOAD_PROPOSALS_PER_DAY,
      documentReadingsPerDay: env.DOCUMENT_READINGS_PER_DAY,
      fleetDailyCapMultiplier: env.FLEET_DAILY_CAP_MULTIPLIER,
      signupAlertEmail: env.SIGNUP_ALERT_EMAIL,
      requirePilotApproval: env.REQUIRE_PILOT_APPROVAL,
      log: {
        info: (o, msg) => app.log.info(o, msg),
        warn: (o, msg) => app.log.warn(o, msg),
      },
    }),
    intervalMs: env.OUTBOX_POLL_MS,
  });

  startExceptionScanRunner(app, {
    intervalMs: env.EXCEPTION_SCAN_POLL_MS,
    thresholdHours: env.EXCEPTION_THRESHOLD_HOURS,
  });

  startDetentionScanRunner(app, { intervalMs: env.DETENTION_SCAN_POLL_MS });
  startStatusAdvanceRunner(app, { intervalMs: env.STATUS_ADVANCE_POLL_MS });
  startAutopilotRunner(app, { intervalMs: env.AUTOPILOT_POLL_MS });

  // Same guard shape the Motive block below already uses: a poll interval
  // set without the config it needs skips the runner rather than crashing
  // the whole process on boot.
  if (env.VERIFY_RECHECK_POLL_MS > 0 && env.FMCSA_WEBKEY) {
    startVerifyRecheckRunner(app, {
      intervalMs: env.VERIFY_RECHECK_POLL_MS,
      staleHours: env.VERIFY_RECHECK_STALE_HOURS,
      fmcsaWebKey: env.FMCSA_WEBKEY,
      fmcsaBaseUrl: env.FMCSA_BASE_URL,
    });
  } else if (env.VERIFY_RECHECK_POLL_MS > 0) {
    app.log.warn({}, 'VERIFY_RECHECK_POLL_MS is set but FMCSA_WEBKEY is not — recheck will not run');
  }

  // Same guard `routes/integrations.ts`'s `requireMotiveConfig`/
  // `requireEncryptionConfig` apply per-request: nothing here can run
  // without all five values, and a deployment that sets the poll interval
  // but forgets one of them should skip the sync rather than crash the
  // whole process on boot.
  if (
    env.MOTIVE_SYNC_POLL_MS > 0 &&
    env.MOTIVE_CLIENT_ID &&
    env.MOTIVE_CLIENT_SECRET &&
    env.MOTIVE_REDIRECT_URI &&
    env.CREDENTIAL_ENCRYPTION_PUBLIC_KEY &&
    env.CREDENTIAL_ENCRYPTION_PRIVATE_KEY
  ) {
    startMotiveSyncRunner(app, {
      intervalMs: env.MOTIVE_SYNC_POLL_MS,
      config: {
        clientId: env.MOTIVE_CLIENT_ID,
        clientSecret: env.MOTIVE_CLIENT_SECRET,
        redirectUri: env.MOTIVE_REDIRECT_URI,
      },
      publicKey: env.CREDENTIAL_ENCRYPTION_PUBLIC_KEY,
      privateKey: env.CREDENTIAL_ENCRYPTION_PRIVATE_KEY,
    });
  } else if (env.MOTIVE_SYNC_POLL_MS > 0) {
    app.log.warn(
      {},
      'MOTIVE_SYNC_POLL_MS is set but Motive or credential-encryption config is incomplete — sync will not run',
    );
  }

  await app.register(helmet);
  // Marketing (haulq.ai) and the app (app.haulq.ai) are separate origins by
  // design — build plan section 6 — so this is a real cross-origin setup, not
  // a development convenience.
  //
  // A function, not a fixed origin, because two route families deliberately
  // do not fit a single-origin policy: `/v1/checkin/*` (the driver app) and
  // `/v1/track/*` (a broker's link) are the public, token-authenticated
  // routes `track.ts`'s own module note describes — "the token is the
  // authority," not a session. A broker opens a tracking link in whatever
  // browser they have open; the driver app is a Capacitor build with no web
  // origin at all (`capacitor://localhost`, which cannot ever equal
  // WEB_ORIGIN no matter what that is set to). Restricting those two route
  // families to WEB_ORIGIN would only ever block the legitimate callers
  // they exist for — everything else keeps the strict single-origin policy.
  // The outer `() =>` is not decoration — Fastify's own `.register(plugin,
  // opts)` calls a function passed as `opts` once, with the instance, and
  // uses *that return value* as what the plugin actually receives
  // (confirmed against @fastify/cors's own test suite, which registers
  // exactly this shape: `register(cors, () => () => {...})`). Passing the
  // per-request delegator directly, without this wrapper, means Fastify
  // calls the delegator itself as the options-factory — `req` arrives as
  // the Fastify instance and `callback` arrives as `undefined` — and the
  // resulting `callback(...)` call throws inside plugin registration in a
  // way that stalls the app before it ever starts rather than surfacing as
  // a clean error. That is exactly what happened here the first time.
  // One more exception, narrower: Quinn's answer stream. The phone app sends
  // everything else through native networking (`CapacitorHttp`), which CORS
  // doesn't touch, but that can't stream or be stopped, so this one request
  // goes from the WebView itself, from the app's own two origins. It is
  // authenticated by a bearer token, never a cookie.
  const APP_ORIGINS = new Set(['capacitor://localhost', 'https://localhost']);
  await app.register(cors, () => (req: FastifyRequest, callback: (err: Error | null, options: { origin: boolean | string; credentials: boolean }) => void) => {
    const isPublicTrackRoute = /^\/v1\/(checkin|track)\//.test(req.url);
    const from = req.headers.origin;
    if (from && APP_ORIGINS.has(from) && req.url === '/v1/quinn/messages') {
      callback(null, { origin: from, credentials: false });
      return;
    }
    callback(null, { origin: isPublicTrackRoute ? true : env.WEB_ORIGIN, credentials: true });
  });

  // `global: false` — nothing gets a limit just by existing. The two route
  // families opted in below (`config: { rateLimit: {...} }` in track.ts)
  // are exactly the ones the CORS policy above just opened to any origin:
  // shortening the driver check-in code from a 256-bit token to an 8-
  // character one a person can say aloud (2^40 combinations) is only safe
  // paired with something that makes guessing it slow, and nothing on this
  // API has ever throttled anything before now.
  await app.register(rateLimit, { global: false });

  /**
   * Liveness. Answers "is the process up", nothing more. Render polls this.
   */
  app.get('/health', async () => ({ status: 'ok' }));

  /**
   * Readiness. Answers "can this process serve a request", which means the
   * database. A health check that does not touch its dependencies reports green
   * through the outage it exists to catch.
   */
  app.get('/ready', async (_req, reply) => {
    try {
      await ping(db);
      return { status: 'ready', database: 'ok' };
    } catch (err) {
      app.log.error({ err }, 'readiness check failed');
      return reply.code(503).send({ status: 'degraded', database: 'unreachable' });
    }
  });

  await app.register(requestContextPlugin);

  // The OpenAPI doc is generated from the same Zod schemas each route
  // validates against, not hand-written separately — see the module note on
  // `trucks.ts` and `loads.ts`, the two routes that opt into this so far.
  // `setValidatorCompiler`/`setSerializerCompiler` must run before any route
  // using `.withTypeProvider<ZodTypeProvider>()` is registered below.
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(fastifySwagger, {
    openapi: {
      info: { title: 'HaulQ API', version: '1.0.0' },
      components: {
        securitySchemes: {
          bearerAuth: { type: 'http', scheme: 'bearer' },
        },
      },
      security: [{ bearerAuth: [] }],
    },
    transform: jsonSchemaTransform,
  });
  await app.register(fastifySwaggerUi, { routePrefix: '/documentation' });

  // Registered without fastify-plugin so its raw-body parser stays scoped to
  // the webhook route — the signature is over the bytes as sent.
  await app.register(webhookRoutes);
  await app.register(orgRoutes);
  await app.register(billingRoutes);
  await app.register(memberRoutes);
  await app.register(truckRoutes);
  await app.register(driverRoutes);
  await app.register(loadRoutes);
  await app.register(brokerRoutes);
  await app.register(trackRoutes);
  await app.register(feasibilityRoutes);
  await app.register(nearbyStopsRoutes);
  await app.register(mechanicsRoutes);
  await app.register(mailboxRoutes);
  await app.register(outboundRoutes);
  await app.register(geocodeRoutes);
  await app.register(integrationRoutes);
  await app.register(appReturnRoutes);
  await app.register(pushRoutes);
  await app.register(payRoutes);
  await app.register(insightsRoutes);
  await app.register(usageRoutes);
  await app.register(importRoutes);
  // Registered without fastify-plugin so its binary body parser stays scoped
  // to these routes rather than applying to every upload in the API.
  await app.register(documentRoutes);
  await app.register(loadProposalRoutes);
  // Unauthenticated-tenant, secret-gated — same family as webhookRoutes above,
  // just Basic Auth instead of an HMAC signature. Ordinary JSON body, so no
  // scoped content type parser needed.
  await app.register(postmarkInboundRoutes);
  await app.register(unipileInboundRoutes);
  await app.register(timelineRoutes);
  // Quinn (QUINN_BUILD_PLAN.md). Behind QUINN_ENABLED: off, the routes don't exist.
  if (env.QUINN_ENABLED) await app.register(quinnRoutes);
  if (env.QUINN_ENABLED) await app.register(quinnAdminRoutes);

  // Still to land:
  //   Phase 0b  /v1/verify

  return app;
}
