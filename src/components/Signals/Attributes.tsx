import { h, type FunctionComponent } from "preact";
import {
  useEffect,
  useErrorBoundary,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type StateUpdater,
} from "preact/hooks";

import { errorAnalytics } from "../../ts/analytics";
import type { OAuthResult, SignalsInstall } from "../../ts/types";

import { Brochure } from "./Brochure";
import { formatError, isUnauthorized, showAddAPIKeyButton } from "./errors";
import {
  SignalsClient,
  type AttributeGroup,
  type SignalsDefinition,
} from "./SignalsClient";

import { JsonViewer } from "../JSONViewer";

import { RefreshCw, Search, X } from "lucide-preact";
import type { MutableRefObject } from "preact/compat";

type SourceFilter = "All" | "Stream" | "Batch" | "External";

/** the most identifiers `get-online-attributes` accepts in one request */
export const MAX_IDENTIFIERS_PER_READ = 100;

const cache = new Map<
  string,
  (
    | {
        attributeKey: string;
        identifier: string;
        [attribute: string]: unknown;
      }
    | undefined
  )[]
>();

export const AttributeGroupData: FunctionComponent<{
  client: SignalsClient;
  eventCount?: number;
  filter?: string | RegExp;
  sourceFilter: SourceFilter;
  groups: AttributeGroup[];
  identifiers: Record<string, Set<string>>;
  includeInstance: boolean;
  orgName: string;
  label: string;
  refresh: number;
  unauthorizedClients: MutableRefObject<Set<SignalsClient>>;
}> = ({
  client,
  eventCount,
  filter,
  sourceFilter,
  groups,
  identifiers,
  includeInstance,
  orgName,
  label,
  refresh,
  unauthorizedClients,
}) => {
  useErrorBoundary(errorAnalytics);
  const [version, setVersion] = useState(
    Math.max(...groups.map(({ version }) => version)),
  );

  const { name, attributes, attribute_key, offline, fields } =
    groups[groups.findIndex((ag) => ag.version === version)];

  const cacheKey = [client.baseUrl, name, version, attribute_key.name].join(
    ".",
  );

  const source: SourceFilter = !offline
    ? "Stream"
    : fields && fields.length
      ? "External"
      : "Batch";
  if (sourceFilter !== source && sourceFilter !== "All") return null;

  const [values, setValues] = useState<
    (
      | {
          attributeKey: string;
          identifier: string;
          [attribute: string]: unknown;
        }
      | undefined
    )[]
  >(cache.get(cacheKey) ?? []);

  // the group version each row's values were read for: the version can change
  // under rows already on screen, and those must not pass for the new version
  const readVersions = useRef<number[]>(values.map(() => version));

  useEffect(() => {
    if (values.length) {
      cache.set(cacheKey, values);
    }
  }, [cacheKey, values]);

  useEffect(() => {
    if (refresh) {
      setValues([]);
    }
  }, [refresh]);

  useEffect(() => {
    let cancelled = false;
    const ids = [...(identifiers[attribute_key.name] ?? [])];

    if (unauthorizedClients.current.has(client)) {
      return;
    }

    const attributeNames = ([] as { name: string }[])
      .concat(...attributes, ...(fields ?? []))
      .map(({ name }) => name);

    /**
     * Reads one chunk of identifiers in a single request. The response holds,
     * per attribute, one value per identifier in request order; rows are
     * written back at their position in `ids` (`offset + j`).
     */
    const fetchChunk = (chunk: string[], offset: number) =>
      client
        .getBatchGroupAttributes({
          name,
          version,
          attributes: attributeNames as [string, ...string[]],
          attribute_key: attribute_key.name,
          identifiers: chunk as [string, ...string[]],
        })
        .then(
          (batchValues) => {
            if (cancelled) return;

            const rows = chunk.map((identifier, j) => {
              const attributeValues: Record<string, unknown> = {};
              for (const [prop, perIdentifier] of Object.entries(batchValues)) {
                attributeValues[prop] = Array.isArray(perIdentifier)
                  ? perIdentifier[j]
                  : undefined;
              }

              // as before: rows with no data keep whatever they last showed
              if (
                !Object.entries(attributeValues).some(
                  ([prop, val]) => val != null && prop != attribute_key.name,
                )
              )
                return undefined;

              return {
                attributeKey: attribute_key.name,
                identifier,
                ...attributeValues,
              };
            });

            rows.forEach((row, j) => {
              if (row) readVersions.current[offset + j] = version;
            });

            if (rows.some(Boolean))
              setValues((current) => {
                const updated = [...current];
                rows.forEach((row, j) => {
                  if (row) updated[offset + j] = row;
                });
                return updated;
              });
          },
          (err) => {
            const unauthorized = isUnauthorized(err);
            if (unauthorized) {
              unauthorizedClients.current.add(client);
            }
            // a newer read has taken over, possibly for another version
            if (cancelled) return;

            setValues((current) => {
              const updated = [...current];
              chunk.forEach((identifier, j) => {
                const shown = updated[offset + j];
                // one failed poll covers a whole chunk: keep values already
                // on screen for this version, unless the client lost access
                if (
                  !unauthorized &&
                  shown &&
                  !("error" in shown) &&
                  readVersions.current[offset + j] === version
                )
                  return;

                updated[offset + j] = {
                  attributeKey: attribute_key.name,
                  identifier,
                  error: err,
                };
              });
              return updated;
            });
          },
        );

    const fetchAllIdentifiers = async () => {
      if (cancelled || !attributeNames.length) return;

      // one request per group per chunk, rather than one per identifier: each
      // request with a Console login costs the server an authz check
      for (let i = 0; i < ids.length; i += MAX_IDENTIFIERS_PER_READ) {
        if (cancelled) break;

        if (unauthorizedClients.current.has(client)) {
          break;
        }

        await fetchChunk(ids.slice(i, i + MAX_IDENTIFIERS_PER_READ), i);
      }
    };

    let timeout = setTimeout(() => {
      fetchAllIdentifiers().then(() => {
        if (client.sandboxToken) {
          timeout = setTimeout(function tick() {
            fetchAllIdentifiers().then(() => {
              if (!cancelled) {
                timeout = setTimeout(tick, 500);
              }
            });
          }, 500);
        } else if (!cancelled) {
          timeout = setTimeout(fetchAllIdentifiers, 5000);
        }
      });
    }, 0);

    return () => {
      cancelled = true;
      clearTimeout(timeout);
    };
  }, [identifiers, version, eventCount, refresh]);

  if (!values.some(Boolean)) return null;

  if (typeof filter === "string") filter = filter.toLowerCase();

  const [definitionSelection, setDefinitionSelection] = useState<string>();
  const showDef =
    definitionSelection &&
    attributes.find((att) => att.name === definitionSelection);

  return (
    <details open>
      <summary key="summary">
        <span class="groupname">{name}</span>
        {includeInstance && <span class="groupinstance">{orgName}</span>}
        <span class="grouplabel">{label}</span>
        {groups.length > 1 ? (
          <select
            class="groupversion"
            disabled={groups.length < 2}
            onChange={({ currentTarget }) =>
              setVersion(parseInt(currentTarget.value, 10))
            }
          >
            {groups.map((ag) => (
              <option value={ag.version} selected={ag.version === version}>
                v{ag.version}
              </option>
            ))}
          </select>
        ) : (
          <span class="groupversion">v{version}</span>
        )}
        <span class="groupsource">{source}</span>
      </summary>
      {showDef ? (
        <figure class="attrdef" key="definition">
          <figcaption onClick={() => setDefinitionSelection(undefined)}>
            Attribute Definition: {showDef.name} <X />
          </figcaption>
          <JsonViewer data={showDef} />
        </figure>
      ) : null}
      {values.map((result) => {
        if (!result) return;
        const { attributeKey, identifier, ...attributes } = result;
        const filtered = Object.entries(attributes).filter(
          ([attribute, value]) => {
            if (!filter) return true;

            if (typeof filter === "string") {
              return (
                name.toLowerCase().includes(filter) ||
                attributeKey.toLowerCase().includes(filter) ||
                identifier.toLowerCase().includes(filter) ||
                attribute.toLowerCase().includes(filter) ||
                String(value).toLowerCase().includes(filter)
              );
            } else {
              return (
                filter.test(name) ||
                filter.test(attributeKey) ||
                filter.test(identifier) ||
                filter.test(attribute) ||
                filter.test(String(value))
              );
            }
          },
        );

        if (!filtered.length) return null;

        return (
          <table key={identifier}>
            <tbody>
              {filtered.map(([attribute, value]) => (
                <tr
                  key={attribute}
                  onClick={() =>
                    setDefinitionSelection((current) =>
                      current === attribute ? undefined : attribute,
                    )
                  }
                >
                  <th>{attribute}</th>
                  <td>
                    {showAddAPIKeyButton(attribute, value) ? (
                      <button
                        type="button"
                        onClick={() => chrome.runtime.openOptionsPage()}
                      >
                        Click here to set an API key to access attribute values
                      </button>
                    ) : (
                      <span>{formatError(value)}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        );
      })}
    </details>
  );
};

const MultiInstanceData: FunctionComponent<{
  attributeKeyIds: Record<string, Set<string>>;
  definitions: (SignalsDefinition | undefined)[];
  eventCount?: number;
  filter?: string | RegExp;
  labelFilter: Record<string, boolean>;
  orgFilter: string;
  sourceFilter: SourceFilter;
  refresh: number;
  unauthorizedClients: MutableRefObject<Set<SignalsClient>>;
}> = ({
  attributeKeyIds,
  definitions,
  eventCount,
  filter,
  labelFilter,
  orgFilter,
  sourceFilter,
  refresh,
  unauthorizedClients,
}) =>
  definitions.map((resources) => {
    if (!resources) return null;
    const {
      client,
      groups,
      info: { orgName, label },
    } = resources;
    if (orgFilter !== "All" && orgFilter !== orgName) return null;
    if (label in labelFilter && !labelFilter[label]) return null;

    const versionGroups = useMemo(
      () =>
        groups.reduce(
          (acc, group) => {
            const key = client.baseUrl + group.name;
            if (!(key in acc)) acc[key] = [];
            acc[key].push(group);
            return acc;
          },
          {} as Record<string, AttributeGroup[]>,
        ),
      [client, groups],
    );

    return Object.values(versionGroups).map((versions) => (
      <AttributeGroupData
        key={`${client.baseUrl}.${versions[0].name}`}
        eventCount={eventCount}
        client={client}
        filter={filter}
        sourceFilter={sourceFilter}
        groups={versions}
        identifiers={attributeKeyIds}
        orgName={orgName}
        label={label}
        includeInstance={definitions.length > 1}
        refresh={refresh}
        unauthorizedClients={unauthorizedClients}
      />
    ));
  });

const AttributesUI: FunctionComponent<{
  attributeKeyIds: Record<string, Set<string>>;
  eventCount?: number;
  signalsDefs: (SignalsDefinition | undefined)[];
  signalsInfo: Record<string, SignalsInstall[]>;
}> = ({ attributeKeyIds, eventCount, signalsDefs, signalsInfo }) => {
  const unauthorizedClients = useRef(new Set<SignalsClient>());
  const stateKey = "signals-attribute-filters";
  const storedFilters = sessionStorage.getItem(stateKey);

  const stored: {
    filter: string;
    labelFilter: Record<string, boolean>;
    orgFilter: string;
    sourceFilter: SourceFilter;
  } = storedFilters
    ? JSON.parse(storedFilters)
    : {
        filter: "",
        labelFilter: {},
        orgFilter: "All",
        sourceFilter: "All",
      };

  const [filter, setFilter] = useState(stored.filter);
  const [labelFilter, setLabelFilter] = useState(stored.labelFilter);
  const [orgFilter, setOrgFilter] = useState(stored.orgFilter);
  const [sourceFilter, setSourceFilter] = useState(stored.sourceFilter);

  const [refresh, setRefresh] = useState(0);

  useEffect(
    () =>
      sessionStorage.setItem(
        stateKey,
        JSON.stringify({ filter, sourceFilter, labelFilter, orgFilter }),
      ),
    [filter, sourceFilter, labelFilter, orgFilter],
  );

  let pattern: string | RegExp = filter;
  try {
    pattern = pattern && new RegExp(pattern, "i");
  } catch (_) {}

  const orgs = new Set<string>();
  const labels = new Set<string>();

  for (const installs of Object.values(signalsInfo)) {
    for (const install of installs) {
      orgs.add(install.orgName);
      labels.add(install.label);
    }
  }

  return (
    <article>
      <div class="attribute-group-controls">
        <label key="search" title="Search Behaviors Attributes">
          <span>
            <Search />
          </span>
          <input
            type="text"
            placeholder="Search Behaviors Attributes"
            onKeyUp={(e) => {
              if (e.currentTarget instanceof HTMLInputElement) {
                setFilter(e.currentTarget.value);
              }
            }}
            value={filter}
          />
        </label>
        <label key="refresh" title="Refresh attributes">
          <button
            type="button"
            onClick={() => {
              cache.clear();
              setRefresh((r) => r + 1);
            }}
          >
            <RefreshCw />
          </button>
        </label>
        {Array.from(labels.values(), (l) => (
          <label key={`lbl-${l}`} class="lbl">
            <input
              type="checkbox"
              checked={labelFilter[l] ?? true}
              onChange={({ currentTarget }) =>
                setLabelFilter((current) => ({
                  ...current,
                  [l]: currentTarget.checked,
                }))
              }
            />
            {l}
          </label>
        ))}
        {orgs.size > 1 ? (
          <label key="orgs" title="Filter organizations">
            <select
              onChange={({ currentTarget }) =>
                setOrgFilter(currentTarget.value ?? "All")
              }
            >
              <option key="all" value="All" selected={orgFilter == "All"}>
                All organizations
              </option>
              {Array.from(orgs, (org) => (
                <option key={org} value={org} selected={orgFilter == org}>
                  {org}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <label key="sources" title="Filter sources">
          <select
            onChange={({ currentTarget }) =>
              setSourceFilter(currentTarget.value as SourceFilter)
            }
          >
            <option value="All" selected={sourceFilter == "All"}>
              All sources
            </option>
            <option value="Stream" selected={sourceFilter == "Stream"}>
              Stream sources
            </option>
            <option value="Batch" selected={sourceFilter == "Batch"}>
              Batch sources
            </option>
            <option value="External" selected={sourceFilter == "External"}>
              External batch sources
            </option>
          </select>
        </label>
      </div>
      {Object.values(attributeKeyIds).some((s) => s.size > 0) ? (
        <MultiInstanceData
          attributeKeyIds={attributeKeyIds}
          definitions={signalsDefs}
          eventCount={eventCount}
          filter={pattern}
          labelFilter={labelFilter}
          orgFilter={orgFilter}
          sourceFilter={sourceFilter}
          refresh={refresh}
          unauthorizedClients={unauthorizedClients}
        />
      ) : orgs.size > (orgs.has("sandbox") ? 1 : 0) ? (
        <p>
          No attribute keys found. Inspect more Events to populate attribute key
          values.
        </p>
      ) : (
        <p>Detecting Signals configuration, hold tight!</p>
      )}
    </article>
  );
};

export const Attributes: FunctionComponent<{
  login?: OAuthResult;
  setLogin: Dispatch<StateUpdater<OAuthResult | undefined>>;
  attributeKeyIds: Record<string, Set<string>>;
  signalsDefs: (SignalsDefinition | undefined)[];
  signalsInfo: Record<string, SignalsInstall[]>;
  eventCount?: number;
}> = ({
  attributeKeyIds,
  eventCount,
  login,
  setLogin,
  signalsDefs,
  signalsInfo,
}) => {
  const signalsAvailable = Object.keys(signalsInfo).length > 0;
  return (
    <main key="app" class="app app--attributes attributes">
      {signalsAvailable ? (
        <AttributesUI
          attributeKeyIds={attributeKeyIds}
          eventCount={eventCount}
          signalsDefs={signalsDefs}
          signalsInfo={signalsInfo}
        />
      ) : (
        <Brochure login={login} setLogin={setLogin} />
      )}
    </main>
  );
};
