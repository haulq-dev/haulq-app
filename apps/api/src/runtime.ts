/**
 * The dependencies a HaulQ process needs, however it was started.
 *
 * Two entry points now use these: the API in `server.ts`, and the outbox worker
 * in `worker.ts`. They live here rather than in `server.ts` for one reason, and
 * it is not tidiness — **a worker that builds its storage or its reader
 * differently from the API is a bug that only appears in production.** The
 * worker writes what the API reads. If one of them picks R2 and the other picks
 * the local disk, every document uploaded through the API becomes unreadable to
 * the process meant to extract it, and the only symptom is documents that sit at
 * `received` forever.
 *
 * So there is one implementation of each decision, and both processes call it.
 *
 * Each of these logs which choice it made. That is deliberate and it is the
 * same argument every time: "the feature is quietly not working" and "the secret
 * never reached this deploy" are otherwise the same symptom, and none of this
 * runs where anyone is watching.
 */

import { ApnsSender } from './push/apns.ts';
import type { PushSender } from './push/sender.ts';
import {
  FilesystemObjectStore,
  r2FromEnv,
  type ObjectStore,
} from '@haulq/db';
import { buildStripeClient, type BillingClient } from './billing/stripe.ts';
import { AzureDocumentReader, ChainedDocumentReader } from './documents/azure-reader.ts';
import { AnthropicModelReader, type ModelDocumentReader } from './documents/model-reader.ts';
import { LocalDocumentReader, type DocumentReader } from './documents/reader.ts';
import { LogMailer, PostmarkMailer, type Mailer } from './email/postmark.ts';
import type { Env } from './env.ts';
import { HereRoutingProvider } from './integrations/here.ts';
import { HereGeocoder } from './integrations/here-geocode.ts';
import { HerePlacesProvider } from './integrations/here-places.ts';
import type { RoutingProvider } from './integrations/routing-provider.ts';
import { UnipileHostedClient, type UnipileClient } from './integrations/unipile.ts';
import { HereMechanicSearchProvider } from './integrations/here-mechanics.ts';

/**
 * The logging surface these builders need.
 *
 * Narrower than Fastify's logger on purpose, so `worker.ts` does not have to
 * construct a Fastify instance to get one. `FastifyBaseLogger` satisfies it
 * structurally, so the API passes `app.log` unchanged.
 */
export interface RuntimeLog {
  info(o: unknown, msg: string): void;
  warn(o: unknown, msg: string): void;
  error(o: unknown, msg: string): void;
}

/**
 * R2 in production, the local filesystem otherwise.
 *
 * Decided by whether the R2 variables are present, not by NODE_ENV, so a
 * staging deploy or a laptop holding real credentials behaves exactly like
 * production without a second switch to keep in step.
 */
export function buildStorage(env: Env, log: RuntimeLog): ObjectStore {
  const r2 = r2FromEnv(env);
  if (r2) {
    log.info({ store: 'r2', bucket: env.R2_BUCKET }, 'object storage ready');
    return r2;
  }

  if (env.NODE_ENV === 'production') {
    // Render's disk does not survive a deploy or a restart. An import is
    // uploaded in one request and committed in another, often an hour later
    // while the carrier checks the column mapping — so this is not a
    // theoretical risk, it is the normal path.
    log.warn(
      { store: 'filesystem', dir: env.STORAGE_DIR },
      'object storage is the local disk IN PRODUCTION — uploads will not survive a deploy. Set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY and R2_BUCKET.',
    );
  } else {
    log.info({ store: 'filesystem', dir: env.STORAGE_DIR }, 'object storage ready');
  }

  return new FilesystemObjectStore(env.STORAGE_DIR);
}

/**
 * The document reader, cheapest pass first.
 *
 * Always starts with the text layer, which costs an inflate and handles the
 * commonest document HaulQ sees — a rate confirmation a broker's TMS generated
 * as a digital PDF. Azure is appended when it is configured, and only ever sees
 * what the first pass declined.
 *
 * That ordering is the cost control, and it is expressed as a list here rather
 * than as a rule somewhere for exactly one reason: the way to make HaulQ pay
 * Azure for documents it could read for free is to reorder this array, which is
 * a thing somebody has to do on purpose.
 */
export function buildDocumentReader(env: Env, log: RuntimeLog): DocumentReader {
  const local = new LocalDocumentReader();

  if (!env.AZURE_DI_ENDPOINT || !env.AZURE_DI_KEY) {
    log.info(
      { readers: local.name, ocr: false },
      'document reader ready — digital PDFs only, scans and photos will wait for OCR. Set AZURE_DI_ENDPOINT and AZURE_DI_KEY to read them.',
    );
    return local;
  }

  const chain = new ChainedDocumentReader([
    local,
    new AzureDocumentReader({ endpoint: env.AZURE_DI_ENDPOINT, key: env.AZURE_DI_KEY }),
  ]);
  log.info({ readers: chain.name, ocr: true }, 'document reader ready');
  return chain;
}

/**
 * The model pass, when a key is configured.
 *
 * Undefined otherwise — `processDocument` treats an unset `modelReader`
 * exactly as it did before this existed, so a fresh clone and CI both work
 * with no account, same as Azure above.
 */
export function buildModelReader(env: Env, log: RuntimeLog): ModelDocumentReader | undefined {
  if (!env.ANTHROPIC_API_KEY) {
    log.info({ modelPass: false }, 'model pass not configured — set ANTHROPIC_API_KEY to read what the deterministic rules decline');
    return undefined;
  }

  const reader = new AnthropicModelReader({ apiKey: env.ANTHROPIC_API_KEY, model: env.ANTHROPIC_MODEL });
  log.info({ modelPass: true, model: reader.name }, 'model pass ready');
  return reader;
}

/**
 * Postmark when a token exists, a logger when it does not.
 *
 * Same shape as `buildStorage`, and the same reason for the warning: a
 * production deploy quietly not sending mail looks exactly like a deploy whose
 * secret never arrived, and the first symptom is an invitation nobody receives.
 */
export function buildMailer(env: Env, log: RuntimeLog): Mailer {
  if (env.POSTMARK_SERVER_TOKEN) {
    log.info({ mailer: 'postmark', from: env.EMAIL_FROM }, 'mailer ready');
    return new PostmarkMailer({
      token: env.POSTMARK_SERVER_TOKEN,
      from: env.EMAIL_FROM,
    });
  }

  const message =
    env.NODE_ENV === 'production'
      ? 'no POSTMARK_SERVER_TOKEN — invitations WILL NOT BE SENT, only logged'
      : 'mailer ready';
  const level = env.NODE_ENV === 'production' ? 'warn' : 'info';
  log[level]({ mailer: 'log' }, message);

  return new LogMailer((o, msg) => log.info(o, msg));
}

/**
 * HERE when a key is configured, undefined otherwise — same shape as
 * `buildModelReader` above. `POST /v1/loads/:id/feasibility` treats an unset
 * provider exactly as `routes/integrations.ts` treats an unset Motive
 * config: a 503, not a crash and not a guess. See `env.ts`'s note on
 * `HERE_API_KEY` for why this is a platform-level credential rather than a
 * per-org one.
 */
export function buildRoutingProvider(env: Env, log: RuntimeLog): RoutingProvider | undefined {
  if (!env.HERE_API_KEY) {
    log.info(
      { routingProvider: false },
      'HERE is not configured — feasibility checks are unavailable. Set HERE_API_KEY to enable them.',
    );
    return undefined;
  }

  log.info({ routingProvider: 'here' }, 'routing provider ready');
  return env.HERE_BASE_URL
    ? new HereRoutingProvider({ apiKey: env.HERE_API_KEY }, env.HERE_BASE_URL)
    : new HereRoutingProvider({ apiKey: env.HERE_API_KEY });
}

/**
 * A Stripe client plus the plan-to-Price map, when both the secret key and
 * the Carrier Core price are set. Same gate shape as `buildRoutingProvider`
 * above: `routes/billing.ts` treats an unset client as a 503, not a guess at
 * a default price.
 */
export function buildBilling(env: Env, log: RuntimeLog): BillingClient | undefined {
  if (!env.STRIPE_SECRET_KEY || !env.STRIPE_PRICE_CARRIER_MONTHLY) {
    log.info(
      { billing: false },
      'Stripe is not configured — checkout is unavailable. Set STRIPE_SECRET_KEY and STRIPE_PRICE_CARRIER_MONTHLY to enable it.',
    );
    return undefined;
  }

  if (!env.STRIPE_PRICE_FLEET_PLATFORM_MONTHLY || !env.STRIPE_PRICE_FLEET_PER_TRUCK_MONTHLY) {
    log.info(
      { billing: 'stripe', fleet: false },
      'Fleet Prices are not configured — Fleet checkout is unavailable. Set STRIPE_PRICE_FLEET_PLATFORM_MONTHLY and STRIPE_PRICE_FLEET_PER_TRUCK_MONTHLY to enable it.',
    );
  } else {
    log.info({ billing: 'stripe', fleet: true }, 'billing ready, Core and Fleet');
  }

  return {
    client: buildStripeClient(env.STRIPE_SECRET_KEY),
    priceIds: {
      carrier: env.STRIPE_PRICE_CARRIER_MONTHLY,
      fleetPlatform: env.STRIPE_PRICE_FLEET_PLATFORM_MONTHLY,
      fleetPerTruck: env.STRIPE_PRICE_FLEET_PER_TRUCK_MONTHLY,
      creditPacks: {
        10: env.STRIPE_PRICE_CREDITS_10,
        25: env.STRIPE_PRICE_CREDITS_25,
        50: env.STRIPE_PRICE_CREDITS_50,
      },
    },
  };
}

/** Same account as `buildRoutingProvider` above — a different HERE endpoint, not a separate credential. */
export function buildGeocoder(env: Env, log: RuntimeLog): HereGeocoder | undefined {
  if (!env.HERE_API_KEY) {
    log.info(
      { geocoder: false },
      'HERE is not configured — address lookup is unavailable. Set HERE_API_KEY to enable it.',
    );
    return undefined;
  }

  log.info({ geocoder: 'here' }, 'geocoder ready');
  // Same instance answers both `Geocoder` and `ReverseGeocoder` — see
  // `here-geocode.ts`'s module note for why those are separate interfaces
  // despite one class implementing both. `server.ts` decorates `geocoder`
  // and `reverseGeocoder` from this single call, not two, so this only
  // logs "geocoder ready" once.
  return new HereGeocoder(
    { apiKey: env.HERE_API_KEY },
    env.HERE_GEOCODE_BASE_URL,
    env.HERE_REVGEOCODE_BASE_URL,
  );
}

/**
 * Same account as `buildRoutingProvider`/`buildGeocoder` above — a fourth
 * HERE endpoint (`/browse`), not a separate credential. Same gate, same
 * degrade-rather-than-fail shape. `FEATURE_REQUESTS_PLAN.md` section 4.
 */
export function buildPlacesProvider(env: Env, log: RuntimeLog): HerePlacesProvider | undefined {
  if (!env.HERE_API_KEY) {
    log.info(
      { placesProvider: false },
      'HERE is not configured — nearby-stop lookup is unavailable. Set HERE_API_KEY to enable it.',
    );
    return undefined;
  }

  log.info({ placesProvider: 'here' }, 'places provider ready');
  return env.HERE_PLACES_BASE_URL
    ? new HerePlacesProvider({ apiKey: env.HERE_API_KEY }, env.HERE_PLACES_BASE_URL)
    : new HerePlacesProvider({ apiKey: env.HERE_API_KEY });
}

/**
 * Same account as `buildPlacesProvider` above, same gate. HERE when a key is
 * configured, undefined otherwise. `GET /v1/mechanics/nearby` treats an unset
 * provider as a 503, not a crash and not a guess. `FEATURE_REQUESTS_PLAN.md`
 * section 3 — this is deliberately the cheap prototype, not a persistent
 * trust-score pipeline.
 */
export function buildMechanicSearchProvider(env: Env, log: RuntimeLog): HereMechanicSearchProvider | undefined {
  if (!env.HERE_API_KEY) {
    log.info(
      { mechanicSearchProvider: false },
      'HERE is not configured — nearby-mechanic search is unavailable. Set HERE_API_KEY to enable it.',
    );
    return undefined;
  }

  log.info({ mechanicSearchProvider: 'here' }, 'mechanic search provider ready');
  return new HereMechanicSearchProvider(
    { apiKey: env.HERE_API_KEY },
    env.HERE_PLACES_BASE_URL,
    env.HERE_DISCOVER_BASE_URL,
  );
}

/**
 * Unipile when both the key and the account's DSN are configured, undefined
 * otherwise — same degrade-rather-than-fail shape as every other optional
 * integration here. `POST /v1/mailbox/connect` and both Unipile webhook
 * routes treat an unset client as a 503. `FEATURE_REQUESTS_PLAN.md`
 * section 1.
 */
/**
 * APNs when its key is configured, undefined otherwise: alerts then go by
 * email only. Same shape as `buildUnipileClient` below. Never a fake in
 * production; tests inject `FakePushSender` through `BuildOptions`.
 */
export function buildPushSender(env: Env, log: RuntimeLog): PushSender | undefined {
  if (!env.APNS_KEY_ID || !env.APNS_TEAM_ID || !env.APNS_PRIVATE_KEY) {
    log.info(
      { push: false },
      'push notifications are not configured — alerts go by email only. Set APNS_KEY_ID, APNS_TEAM_ID and APNS_PRIVATE_KEY to enable them.',
    );
    return undefined;
  }
  const sender = new ApnsSender({
    keyId: env.APNS_KEY_ID,
    teamId: env.APNS_TEAM_ID,
    privateKey: env.APNS_PRIVATE_KEY,
    bundleId: env.APNS_BUNDLE_ID,
    environment: env.APNS_ENV,
  });
  log.info({ push: sender.name, bundleId: env.APNS_BUNDLE_ID }, 'push sender ready');
  return sender;
}

export function buildUnipileClient(env: Env, log: RuntimeLog): UnipileClient | undefined {
  if (!env.UNIPILE_API_KEY || !env.UNIPILE_DSN) {
    log.info(
      { unipileClient: false },
      'Unipile is not configured — mailbox connect is unavailable. Set UNIPILE_API_KEY and UNIPILE_DSN to enable it.',
    );
    return undefined;
  }

  log.info({ unipileClient: 'unipile' }, 'unipile client ready');
  return new UnipileHostedClient({ apiKey: env.UNIPILE_API_KEY, dsn: env.UNIPILE_DSN });
}
