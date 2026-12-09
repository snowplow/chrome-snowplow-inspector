import { afterEach, describe, expect, jest, test } from "@jest/globals";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/preact";
import {
  SignalsAPIError,
  type GetBatchGroupAttributesRequest,
} from "@snowplow/signals-core";

import { h } from "preact";

import { AttributeGroupData, MAX_IDENTIFIERS_PER_READ } from "./Attributes";
import type { AttributeGroup, SignalsClient } from "./SignalsClient";

type BatchRead = (
  request: GetBatchGroupAttributesRequest,
) => Promise<Record<string, unknown[]>>;

const group = {
  name: "engagement",
  version: 2,
  attribute_key: { name: "domain_userid" },
  offline: false,
  fields: null,
  attributes: [{ name: "page_views" }, { name: "last_page" }],
} as unknown as AttributeGroup;

// rows are cached per baseUrl + group, so give each test its own install
let installs = 0;

const makeClient = (
  getBatchGroupAttributes: BatchRead,
  sandboxToken?: string,
) => {
  const client = {
    baseUrl: `https://signals-${++installs}.example.com`,
    sandboxToken,
    getGroupAttributes: jest.fn(() => Promise.resolve({})),
    getBatchGroupAttributes: jest.fn(getBatchGroupAttributes),
  };
  return client;
};

const groupData = (
  client: ReturnType<typeof makeClient>,
  identifiers: Record<string, Set<string>>,
  unauthorized: Set<SignalsClient>,
  refresh = 0,
  groups = [group],
) => (
  <AttributeGroupData
    client={client as unknown as SignalsClient}
    groups={groups}
    identifiers={identifiers}
    sourceFilter="All"
    includeInstance={false}
    orgName="Acme"
    label="prod"
    refresh={refresh}
    unauthorizedClients={{ current: unauthorized }}
  />
);

const renderGroup = (
  client: ReturnType<typeof makeClient>,
  ids: string[],
  unauthorized = new Set<SignalsClient>(),
) => render(groupData(client, { domain_userid: new Set(ids) }, unauthorized));

/** runs timers due within `ms`, and the reads they start */
const advance = (ms: number) =>
  act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });

/** answers each request with one value per identifier it was sent */
const echo: BatchRead = ({ identifiers }) =>
  Promise.resolve({
    domain_userid: identifiers,
    page_views: identifiers.map((_, i) => i + 1),
    last_page: identifiers.map((id) => `/page-for-${id}`),
  });

const idList = (n: number) => Array.from({ length: n }, (_, i) => `duid-${i}`);

describe("AttributeGroupData", () => {
  afterEach(() => {
    cleanup();
    jest.useRealTimers();
  });

  test("reads all identifiers of a group in one request, not one each", async () => {
    const ids = idList(25);
    const client = makeClient(echo);

    renderGroup(client, ids);

    await screen.findByText("/page-for-duid-24");

    expect(client.getGroupAttributes).not.toHaveBeenCalled();
    expect(client.getBatchGroupAttributes).toHaveBeenCalledTimes(1);
    expect(client.getBatchGroupAttributes).toHaveBeenCalledWith({
      name: "engagement",
      version: 2,
      attributes: ["page_views", "last_page"],
      attribute_key: "domain_userid",
      identifiers: ids as [string, ...string[]],
    });
  });

  test(`splits identifiers into requests of at most ${MAX_IDENTIFIERS_PER_READ}`, async () => {
    const ids = idList(MAX_IDENTIFIERS_PER_READ + 50);
    const client = makeClient(echo);

    renderGroup(client, ids);

    await screen.findByText(`/page-for-duid-${ids.length - 1}`);

    const sent = client.getBatchGroupAttributes.mock.calls.map(
      ([{ identifiers }]) => identifiers,
    );
    expect(sent).toEqual([
      ids.slice(0, MAX_IDENTIFIERS_PER_READ),
      ids.slice(MAX_IDENTIFIERS_PER_READ),
    ]);
  });

  test("maps each value back to its identifier and skips empty rows", async () => {
    const client = makeClient(() =>
      Promise.resolve({
        domain_userid: ["a", "b", "c"],
        page_views: [3, null, 7],
        last_page: ["/a", null, ["/c", "/c2"]],
      }),
    );

    const { container } = renderGroup(client, ["a", "b", "c"]);

    await screen.findByText("/a");

    const tables = container.querySelectorAll("table");
    expect(tables).toHaveLength(2);
    expect(tables[0].textContent).toContain("3");
    expect(tables[0].textContent).toContain("/a");
    expect(tables[1].textContent).toContain("7");
    expect(tables[1].textContent).toContain('["/c","/c2"]');
    const cells = Array.from(container.querySelectorAll("td"), (td) =>
      td.textContent?.trim(),
    );
    expect(cells).not.toContain("b");
  });

  test("shows a failed request's error on each row and stops on 401", async () => {
    const unauthorized = new Set<SignalsClient>();
    const client = makeClient(() =>
      Promise.reject(new SignalsAPIError(401, '{"error":"no access"}')),
    );

    const { container } = renderGroup(
      client,
      idList(MAX_IDENTIFIERS_PER_READ + 1),
      unauthorized,
    );

    await waitFor(() => expect(unauthorized.size).toBe(1));
    await waitFor(() =>
      expect(container.querySelectorAll("table")).toHaveLength(
        MAX_IDENTIFIERS_PER_READ,
      ),
    );

    // the second chunk is never requested once the client is unauthorized
    expect(client.getBatchGroupAttributes).toHaveBeenCalledTimes(1);
  });

  test("re-reads every 500ms with a sandbox token, one request per chunk", async () => {
    jest.useFakeTimers();
    const client = makeClient(echo, "sandbox-token");

    renderGroup(client, idList(MAX_IDENTIFIERS_PER_READ + 50));

    await advance(0);
    expect(client.getBatchGroupAttributes).toHaveBeenCalledTimes(2);

    await advance(500);
    expect(client.getBatchGroupAttributes).toHaveBeenCalledTimes(4);

    await advance(500);
    expect(client.getBatchGroupAttributes).toHaveBeenCalledTimes(6);
    expect(client.getGroupAttributes).not.toHaveBeenCalled();
  });

  test("re-reads after 5s with a Console login, one request per chunk", async () => {
    jest.useFakeTimers();
    const client = makeClient(echo);

    renderGroup(client, idList(MAX_IDENTIFIERS_PER_READ + 50));

    await advance(0);
    expect(client.getBatchGroupAttributes).toHaveBeenCalledTimes(2);

    await advance(4999);
    expect(client.getBatchGroupAttributes).toHaveBeenCalledTimes(2);

    await advance(1);
    expect(client.getBatchGroupAttributes).toHaveBeenCalledTimes(4);
    expect(client.getGroupAttributes).not.toHaveBeenCalled();
  });

  test("keeps values on screen when a later poll fails", async () => {
    jest.useFakeTimers();
    const client = makeClient(
      () => Promise.reject(new SignalsAPIError(503, '{"error":"busy"}')),
      "sandbox-token",
    );
    client.getBatchGroupAttributes.mockImplementationOnce(() =>
      Promise.resolve({
        domain_userid: ["a", "b"],
        page_views: [3, null],
        last_page: ["/a", null],
      }),
    );

    const { container } = renderGroup(client, ["a", "b"]);

    await advance(0);
    expect(screen.getByText("/a")).toBeDefined();

    await advance(500);
    expect(client.getBatchGroupAttributes).toHaveBeenCalledTimes(2);

    // "a" keeps its values; "b" had none, so it shows the error instead
    const tables = container.querySelectorAll("table");
    expect(tables).toHaveLength(2);
    expect(tables[0].textContent).toContain("/a");
    expect(tables[0].textContent).not.toContain("503");
    expect(tables[1].textContent).toContain("503: busy");
  });

  test("drops a read that finishes after the group was refreshed", async () => {
    let finishStale: (values: Record<string, unknown[]>) => void = () => {};
    const client = makeClient(() =>
      Promise.resolve({
        domain_userid: ["a"],
        page_views: [2],
        last_page: ["/fresh"],
      }),
    );
    client.getBatchGroupAttributes.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishStale = resolve;
        }),
    );

    const unauthorized = new Set<SignalsClient>();
    const identifiers = { domain_userid: new Set(["a"]) };
    const { rerender } = render(groupData(client, identifiers, unauthorized));

    await waitFor(() =>
      expect(client.getBatchGroupAttributes).toHaveBeenCalledTimes(1),
    );

    rerender(groupData(client, identifiers, unauthorized, 1));
    await screen.findByText("/fresh");

    await act(async () => {
      finishStale({
        domain_userid: ["a"],
        page_views: [1],
        last_page: ["/stale"],
      });
    });

    expect(screen.queryByText("/stale")).toBeNull();
    expect(screen.getByText("/fresh")).toBeDefined();
  });

  test("drops values of the previous version when a read for another version fails", async () => {
    const client = makeClient(() =>
      Promise.reject(new SignalsAPIError(404, '{"error":"not found"}')),
    );
    client.getBatchGroupAttributes.mockImplementationOnce(() =>
      Promise.resolve({
        domain_userid: ["a"],
        page_views: [3],
        last_page: ["/from-v2"],
      }),
    );
    const v1 = { ...group, version: 1 } as AttributeGroup;

    const { container } = render(
      groupData(client, { domain_userid: new Set(["a"]) }, new Set(), 0, [
        v1,
        group,
      ]),
    );

    await screen.findByText("/from-v2");

    const select = container.querySelector("select")!;
    select.value = "1";
    fireEvent.change(select);

    await screen.findByText("404: not found");
    expect(client.getBatchGroupAttributes).toHaveBeenLastCalledWith(
      expect.objectContaining({ version: 1 }),
    );
    expect(screen.queryByText("/from-v2")).toBeNull();
  });
});
