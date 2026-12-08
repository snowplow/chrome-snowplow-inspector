import { afterEach, describe, expect, jest, test } from "@jest/globals";

// load through the index, as the app does: the registry modules import each
// other, and loading DataStructures on its own hits the cycle half-built
import { DataStructuresRegistry } from ".";
import { MAX_CONCURRENT_WALKS } from "./DataStructures";

const ORGS = 5;

const registries = () =>
  Array.from(
    { length: ORGS },
    (_, i) =>
      new DataStructuresRegistry({
        kind: "ds",
        name: `org ${i}`,
        organizationId: `00000000-0000-0000-0000-00000000000${i}`,
        // a valid token skips the auth request, so only catalogue fetches run
        accessToken: "Bearer token",
        accessExpiry: new Date(Date.now() + 3600000),
      }),
  );

const schema = (org: string) => ({
  $schema:
    "http://iglucentral.com/schemas/com.snowplowanalytics.self-desc/schema/jsonschema/1-0-0#",
  self: {
    vendor: `com.${org}`,
    name: "page",
    format: "jsonschema",
    version: "1-0-0",
  },
  type: "object",
});

/** holds each catalogue request open until the test answers it */
const holdCatalogues = () => {
  const pending: ((ok: boolean) => void)[] = [];
  const fetch = jest.spyOn(globalThis, "fetch").mockImplementation((url) => {
    const org = String(url).match(/organizations\/([^/]+)\//)![1];
    return new Promise((resolve) =>
      pending.push((ok) =>
        resolve(
          ok
            ? new Response(JSON.stringify([schema(org)]), { status: 200 })
            : // HTTP errors already resolve to an empty catalogue; a body
              // that fails to parse is what rejects the walk
              new Response("<html>truncated", { status: 200 }),
        ),
      ),
    );
  });
  return { fetch, pending };
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("DataStructuresRegistry.walk", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test(`downloads at most ${MAX_CONCURRENT_WALKS} org catalogues at once`, async () => {
    const { fetch, pending } = holdCatalogues();

    const walks = Promise.all(registries().map((reg) => reg.walk()));

    await settle();
    expect(fetch).toHaveBeenCalledTimes(MAX_CONCURRENT_WALKS);

    // each finished catalogue lets exactly one more start
    for (let done = 1; done <= ORGS; done++) {
      pending[done - 1](true);
      await settle();
      expect(fetch).toHaveBeenCalledTimes(
        Math.min(ORGS, MAX_CONCURRENT_WALKS + done),
      );
    }

    const catalogues = await walks;
    expect(catalogues.map((c) => c.length)).toEqual(Array(ORGS).fill(1));
  });

  test("a catalogue that fails to parse frees its slot for the next org", async () => {
    const { fetch, pending } = holdCatalogues();

    const walks = Promise.allSettled(registries().map((reg) => reg.walk()));

    await settle();
    expect(fetch).toHaveBeenCalledTimes(MAX_CONCURRENT_WALKS);

    for (let done = 1; done <= ORGS; done++) {
      pending[done - 1](false);
      await settle();
    }

    expect(fetch).toHaveBeenCalledTimes(ORGS);
    const results = await walks;
    expect(results.map((r) => r.status)).toEqual(Array(ORGS).fill("rejected"));
  });
});
