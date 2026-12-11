import { Registry } from "./Registry";
import type { RegistrySpec } from "../../types";
import { type IgluUri, IgluSchema, ResolvedIgluSchema } from "../IgluSchema";
import { doOAuthFlow } from "../../oauth";

const INSIGHTS_API_ENDPOINT = "https://console.snowplowanalytics.com/";

const REQUEST_TIMEOUT_MS = 5000;

/**
 * How many org catalogues may download and parse at once, across every walk.
 * Each walk parses the org's whole DEV catalogue on the panel's thread, so
 * walking every org of a multi-org login together froze the panel.
 */
export const MAX_CONCURRENT_WALKS = 2;

/** longest a walk may hold its slot, from auth to the parsed catalogue */
export const WALK_TIMEOUT_MS = 15000;

let activeWalks = 0;
const queuedWalks: (() => void)[] = [];

const acquireWalkSlot = (): Promise<void> => {
  if (activeWalks < MAX_CONCURRENT_WALKS) {
    activeWalks++;
    return Promise.resolve();
  }
  return new Promise((start) => queuedWalks.push(start));
};

const releaseWalkSlot = () => {
  // hand the slot straight to the next walk, so no new caller can take it first
  const next = queuedWalks.shift();
  if (next) next();
  else activeWalks--;
};

type InsightsAuthResponse = {
  accessToken: string;
};

export class DataStructuresRegistry extends Registry {
  override fields = {
    organizationId: {
      title: "Organization ID",
      type: "text",
      description: "Insights Console Organization UUID",
      required: true,
      pattern: "^[a-fA-F0-9\\-]{36}$",
    },
    apiKey: {
      title: "Insights Console API Key",
      type: "password",
      description: "Insights Console API key to request access token with",
      pattern: "^[a-fA-F0-9\\-]{36}$",
      required: false,
    },
    useOAuth: {
      title: "Use OAuth",
      type: "checkbox",
      description: "Attempt a login with OAuth instead of API Key",
      required: false,
    },
    dsApiEndpoint: {
      title: "API Endpoint",
      type: "url",
      description: "Primary Data Structures API endpoint",
      required: false,
      placeholder: INSIGHTS_API_ENDPOINT,
    },
  };

  override obsoleteOptions = [
    "clientId",
    "clientSecret",
    "oauthUsername",
    "oauthPassword",
    "oauthApiEndpoint",
    "oauthAudience",
  ];

  private readonly dsApiEndpoint: URL;

  private readonly organizationId: string;
  private readonly apiKey: string;

  private readonly cache: Map<IgluUri, Promise<ResolvedIgluSchema>> = new Map();
  private accessToken?: string;
  private accessExpiry?: Date;
  private useOAuth?: boolean;

  private authLock?: Promise<RequestInit["headers"]>;

  constructor(spec: RegistrySpec) {
    super(spec);

    this.dsApiEndpoint = new URL(
      spec["dsApiEndpoint"] || INSIGHTS_API_ENDPOINT,
    );

    this.organizationId = spec["organizationId"];
    this.apiKey = spec["apiKey"];

    this.accessToken = spec["accessToken"];
    this.accessExpiry = spec["accessExpiry"];
    this.useOAuth = spec["useOAuth"];
  }

  /** `signal` can abort the request at any point, including the body read */
  private fetch(
    apiPath: string,
    signal?: AbortSignal,
  ): ReturnType<typeof fetch> {
    return this.auth().then((headers) => {
      const ac = new AbortController();
      const id = setTimeout(ac.abort.bind(ac), REQUEST_TIMEOUT_MS);
      if (signal?.aborted) ac.abort();
      else signal?.addEventListener("abort", () => ac.abort(), { once: true });

      const opts: Partial<RequestInit> = {
        headers,
        referrerPolicy: "origin",
        signal: ac.signal,
      };

      return fetch(
        new URL(
          apiPath.replace(
            "/organizations/",
            `/organizations/${this.organizationId}/`,
          ),
          this.dsApiEndpoint,
        ).href,
        opts,
      ).then((resp) => {
        clearTimeout(id);
        return resp.ok ? resp : Promise.reject("HTTP_ERROR");
      });
    });
  }

  private auth(): Promise<RequestInit["headers"]> {
    if (this.authLock) return this.authLock;

    return (this.authLock =
      (this.useOAuth ?? false) ? this.oauthAuth() : this.apiAuth())
      .then((auth) => {
        this.updated = true;
        this.authLock = undefined;
        return auth;
      })
      .catch((reason) => {
        this.opts["statusReason"] = reason;
        this.lastStatus = "UNHEALTHY";
        this.authLock = undefined;
        return Promise.reject();
      });
  }

  private apiAuth() {
    const now = new Date();
    if (this.accessToken && this.accessExpiry && now < this.accessExpiry) {
      return Promise.resolve({ Authorization: this.accessToken });
    }

    if (!this.apiKey || !this.organizationId)
      return Promise.reject("Missing credentials");

    const opts: Partial<RequestInit> = {
      method: "GET",
      referrerPolicy: "origin",
      headers: {
        "X-API-Key": this.apiKey,
      },
    };

    return this.requestPermissions(`${this.dsApiEndpoint.origin}/*`)
      .then(() =>
        fetch(
          new URL(
            `api/msc/v1/organizations/${this.organizationId}/credentials/v2/token`,
            this.dsApiEndpoint,
          ).href,
          opts,
        ),
      )
      .then((resp) => (resp.ok ? resp.json() : Promise.reject("AUTH_ERROR")))
      .then((resp: InsightsAuthResponse) => {
        this.opts.accessToken = this.accessToken = `Bearer ${resp.accessToken}`;
        this.opts.accessExpiry = this.accessExpiry = new Date(
          Date.now() + 3600000,
        );
        return { Authorization: this.accessToken };
      });
  }

  private oauthAuth() {
    const now = new Date();
    if (this.accessToken && this.accessExpiry && now < this.accessExpiry) {
      return Promise.resolve({ Authorization: this.accessToken });
    }

    return doOAuthFlow(false).then(({ access, authentication }) => {
      if (authentication.headers) {
        const { headers } = authentication;
        let at: string;
        if (Array.isArray(headers)) {
          const auth = headers.find(
            ([k, v]) => k.toLowerCase() === "authorization",
          );
          at = auth ? auth[1] : "";
        } else if (headers instanceof Headers) {
          at = headers.get("Authorization")!;
        } else {
          at = headers["Authorization"];
        }
        this.opts.accessToken = this.accessToken = at;
        this.opts.accessExpiry = this.accessExpiry = new Date(
          access.exp * 1000,
        );
        return authentication.headers;
      }
    });
  }

  resolve(schema: IgluSchema): Promise<ResolvedIgluSchema> {
    if (this.cache.has(schema.uri())) return this.cache.get(schema.uri())!;

    if (this.vendorPrefixes && this.vendorPrefixes.length) {
      if (
        !this.vendorPrefixes.some((prefix) => schema.vendor.startsWith(prefix))
      )
        return Promise.reject("PREFIX_MISMATCH");
    }

    if (!this.cache.size) {
      return this.walk().then(() =>
        this.cache.has(schema.uri()) ? this.resolve(schema) : Promise.reject(),
      );
    } else return Promise.reject();
  }

  status() {
    this.lastStatus = this.lastStatus || "OK";

    return Promise.race([
      this.requestPermissions(`${this.dsApiEndpoint.origin}/*`),
      new Promise((_, f) =>
        setTimeout(f, REQUEST_TIMEOUT_MS, "Permission timeout"),
      ),
    ])
      .then(() => this.auth())
      .then(() => {
        const now = new Date();
        if (this.accessToken && this.accessExpiry && now < this.accessExpiry) {
          return "OK";
        } else {
          return Promise.reject("AUTH_EXPIRED");
        }
      })
      .catch((reason) => {
        this.opts["statusReason"] = reason;
        this.lastStatus = "UNHEALTHY";
        return Promise.resolve(this.lastStatus);
      });
  }

  _walk() {
    return acquireWalkSlot()
      .then(() => {
        // a walk that stalls in auth or while reading the body would hold its
        // slot forever and queue every other org behind it, so give up on it
        const walk = new AbortController();
        const stalled = setTimeout(() => walk.abort(), WALK_TIMEOUT_MS);
        const timedOut = new Promise<never>((_, reject) =>
          walk.signal.addEventListener("abort", () => reject("WALK_TIMEOUT")),
        );

        return Promise.race([this.fetchCatalog(walk.signal), timedOut]).finally(
          () => clearTimeout(stalled),
        );
      })
      .finally(releaseWalkSlot);
  }

  private fetchCatalog(signal: AbortSignal) {
    return this.fetch(
      "api/msc/v1/organizations/data-structures/v1/schemas/versions?env=DEV",
      signal,
    )
      .then(
        (r) => r.json(),
        () => [],
      )
      .then(
        (
          schemas: {
            self: {
              vendor: string;
              name: string;
              format: string;
              version: string;
            };
          }[],
        ) => {
          const catalog: IgluSchema[] = [];

          for (const schema of schemas) {
            const { name, vendor, format, version } = schema.self;

            const uri = new IgluSchema(vendor, name, format, version);
            catalog.push(uri);

            const resolved = uri.resolve(schema, this);

            if (resolved) this.cache.set(uri.uri(), Promise.resolve(resolved));
          }

          return catalog;
        },
      );
  }
}
