# Cache-Stable Progressive Tool Discovery and Activation

> Working proposal for discussion. This is a repository-side pre-SEP draft, not an upstream MCP SEP and not an adopted MCP specification.

- Draft date: 2026-12-02
- Proposed track: Standards Track candidate for the discovery contract, with an optional host/provider integration profile
- Intended discussion: MCP Core Primitives Working Group, with the Primitive Grouping Interest Group's experimental repository as an implementation-alignment venue
- Author and sponsor: Unassigned
- Upstream SEP number: None

## Abstract

This proposal defines a cache-stable interaction model for discovering and invoking tools from large or dynamic catalogs. It separates catalog discovery, host-side model exposure, and server-side dispatch preparation. Searching, ranking, warming, or preparing a tool MUST NOT mutate the canonical MCP tool inventory or emit tools/list_changed. A host keeps a stable model-facing dispatcher available and routes calls through ordinary MCP tools/call. Hosts that support provider-native incremental tool addition MAY expose resolved tools through an append-only provider adapter while keeping the original tool definitions and ordering unchanged.

The baseline works with ordinary chat histories and model APIs that expose a fixed tools array. The optional native profile uses provider-specific append mechanisms when available and falls back to the stable dispatcher otherwise. Cache behavior remains provider-controlled. The protocol guarantee is narrower and testable: discovery and activation do not alter the server's canonical tool surface, so they cannot themselves change the tool-definition prefix sent by a conforming host.

This draft targets the current MCP progressive-discovery work and is intended to collect implementation evidence before any formal SEP submission. Method names and extension negotiation are provisional pending alignment with the Core Primitives Working Group. The public progressive-disclosure repository is maintained by the Primitive Grouping Interest Group. That repository is an incubation venue, not the formal SEP approval path. Formal sponsorship must come from a Working Group or the Core Maintainer group.

## Motivation

MCP clients commonly load tool definitions from tools/list and make some or all of them available to a model. As a catalog grows, this increases context and selection costs. Dynamically exposing or removing a tool can also change the model API's tools array. Provider prompt caches often depend on a stable prefix that includes tool definitions, so editing that array can reduce reuse of the cached prefix.

The current MCP client guidance already describes progressive discovery, host-side schema caching, a stable search meta-tool, and a stable call_tool dispatcher as cache-preserving approaches. The protocol does not yet define interoperable discovery and activation semantics that distinguish a tool being found or prepared from a change to the canonical tools/list inventory.

The distinction matters for predictive activation. A server may infer that a debugger or network tool will soon be needed and prepare its dispatcher before the model asks for it. That prediction should improve availability without forcing the host to rewrite its model-facing tool definitions. Search results and activation state are also not authorization grants. A successful discovery or preparation step must never elevate the caller's authority.

This proposal builds on a stable-surface pattern being developed in jshookmcp. The draft implementation separates warmed dispatch handlers from definitions exposed through tools/list. Its idle-only policy delays exposure while the host cache is presumed warm. This is implementation evidence under development, while the proposal removes reliance on time-based cache-temperature guesses for the normal discovery path.

## Terminology

- **Catalog entry**: A server-owned canonical description of a tool, including its stable identity and schema version.
- **Discovery**: Searching or traversing catalog entries and returning compact descriptors.
- **Resolution**: Retrieving the complete canonical definition for a selected catalog entry.
- **Preparation**: Making a tool routable or warming implementation resources. Preparation does not expose a tool definition to the model.
- **Model exposure**: Adding a tool definition to the model API request surface, either at conversation start or through a provider-native append mechanism.
- **Canonical tool surface**: The definitions returned by the server's ordinary tools/list operation.
- **Stable dispatcher**: A fixed model-facing tool, such as call_tool, that accepts a server-scoped tool identity and arguments and routes the call through MCP.

The word “active” is ambiguous across hosts and servers. Implementations SHOULD report whether a tool is discovered, resolved, prepared, or model-exposed instead of returning a single boolean active state.

## Specification

### 1. Invariants

A conforming implementation MUST preserve these invariants:

1. Discovery and preparation MUST NOT add, remove, rename, reorder, or modify entries in the canonical tools/list result.
2. Discovery and preparation MUST NOT emit notifications/tools/list_changed.
3. A change to a tool's canonical name, description, input schema, output schema, annotations, or authorization-relevant metadata MUST change its schema digest and follow the existing list invalidation rules.
4. The host MUST enforce authorization and policy at invocation time. Discovery, preparation, cached descriptors, and provider-native exposure MUST NOT grant permission.
5. The host MUST retain a stable dispatcher fallback for clients or providers without incremental tool addition.
6. Implementations MUST distinguish a cache-preserving server-side operation from a provider cache hit. The protocol can guarantee stable tool definitions, but cannot guarantee provider retention, cache admission, or a cache hit.

### 2. Capability negotiation

A server that implements this extension advertises an extension identifier and version during normal MCP capability discovery. The initial prototype may use the existing experimental capability mechanism. Before standardization, the Working Group should choose the final extension registration point and identifier.

Suggested shape:

    {
      "experimental": {
        "io.modelcontextprotocol/progressive-tools": {
          "version": 1,
          "operations": ["search", "resolve", "prepare"]
        }
      }
    }

Clients that do not recognize this capability continue to use ordinary tools/list and tools/call. Servers MUST NOT require extension support for tools already present in tools/list.

### 3. Discovery and resolution

The extension defines a compact discovery operation and a full-resolution operation. The operation names below are provisional and may be mapped onto the Groups proposal's list/get operations if that is the group's preferred model.

A search request accepts plain text and bounded result controls:

    {
      "query": "capture browser requests and inspect the response body",
      "limit": 8,
      "cursor": null,
      "detail": "summary"
    }

The response returns stable, server-scoped references and concise descriptors:

    {
      "catalogRevision": "sha256:4f8d...",
      "results": [
        {
          "toolRef": "urn:mcp:server.example:network.get_response_body",
          "name": "network_get_response_body",
          "title": "Read a captured response body",
          "description": "Returns the body for a captured network response.",
          "schemaDigest": "sha256:ab12...",
          "prepared": false
        }
      ],
      "nextCursor": null
    }

A resolution request returns the canonical schema and metadata for selected references:

    {
      "toolRefs": ["urn:mcp:server.example:network.get_response_body"],
      "catalogRevision": "sha256:4f8d..."
    }

The response includes each full tool definition, its schemaDigest, and the catalogRevision used to resolve it. A reference is scoped to the server identity and MUST NOT be accepted by another server. The server MAY support keyword, semantic, or hybrid search, but MUST treat the query as untrusted plain text, apply normal access filtering, and avoid returning entries the caller is not allowed to discover.

Catalog results SHOULD support levels of detail such as name-only, summary, and full schema. Search results SHOULD be deterministic for a fixed catalog revision, query, and server policy, or include an explicit ranking revision when ranking behavior is not deterministic. Cursor pagination MUST be bound to the catalog revision and caller's access scope.

### 4. Preparation and activation semantics

Preparation is an optional server-side operation. It may warm a handler, load a module, establish a route, or populate a bounded dispatch cache. It MUST NOT change tools/list, model-visible API tool definitions, or authorization policy.

Suggested request:

    {
      "toolRefs": ["urn:mcp:server.example:network.get_response_body"],
      "catalogRevision": "sha256:4f8d...",
      "ttlMs": 900000
    }

Suggested response:

    {
      "prepared": [
        {
          "toolRef": "urn:mcp:server.example:network.get_response_body",
          "schemaDigest": "sha256:ab12...",
          "expiresAt": "2026-12-02T10:15:00Z"
        }
      ],
      "unavailable": []
    }

Preparation is advisory and idempotent. Servers MAY decline it, expire prepared state early, or prepare lazily during invocation. The host MUST handle those cases through the normal invocation error path. A prepared reference is not a bearer authorization token. If a server uses an opaque handle for routing, it MUST bind the handle to the server, session or principal, canonical schema digest, and expiry, and MUST re-check authorization on every call.

The protocol SHOULD prefer stateless discovery and host-managed context. Preparation exists only as an optimization for servers that benefit from warming. Implementations that do not need server-side warming can omit it.

### 5. Invocation through a stable surface

The baseline host exposes one stable dispatcher to the model. Its shape is fixed for the lifetime of the model conversation:

    {
      "name": "mcp_invoke",
      "arguments": {
        "serverId": "server.example",
        "toolRef": "urn:mcp:server.example:network.get_response_body",
        "schemaDigest": "sha256:ab12...",
        "arguments": {
          "requestId": "req-42"
        }
      }
    }

The host validates arguments against the resolved schema, applies local policy and user-consent requirements, and invokes the selected server using ordinary MCP tools/call or the server's stable call_tool meta-tool. The model-facing mcp_invoke definition does not change when a new tool is discovered or prepared. Hosts MAY use a different fixed dispatcher name, but MUST preserve the same stable-surface behavior.

The server continues to support ordinary tools/call for tools in tools/list. A legacy host may ignore discovery and preparation capabilities and operate as before. Search-based hosts can progressively add definitions to their internal catalog without requiring the server to expose them in tools/list.

### 6. Optional provider-native incremental tool profile

A host MAY expose a resolved tool as a provider-native tool when its model API supports incremental or append-only tool additions that preserve the existing cache boundary. This is a host/provider adapter profile, not a server-to-provider operation. The MCP server returns a canonical definition and schema digest. The host translates that definition into the provider's supported append mechanism.

A conforming native adapter MUST:

- Preserve the original tool definitions, order, and prefix boundary.
- Append new definitions using the provider's documented incremental mechanism.
- Avoid rebuilding the full tools array when the provider offers an append operation.
- Keep a mapping from provider tool name to server identity, toolRef, and schemaDigest.
- Validate the provider's arguments against the resolved MCP schema before invocation.
- Fall back to the stable dispatcher when the provider or model does not support incremental additions.
- Remove or retire exposed definitions only at a conversation boundary unless the provider documents a cache-safe removal mechanism.

The MCP protocol MUST NOT encode a provider's request fields, beta headers, cache identifiers, or cache billing rules. A host MAY advertise support for this profile in its own capabilities or configuration. The server's optional inlineToolDefinition response field may be retained as a transitional hint, but the canonical resolved definition is the source of truth.

### 7. Catalog changes and notifications

The server maintains a catalogRevision that changes when the discoverable canonical catalog changes. A ranking-weight adjustment, predictive boost, preparation event, or warm-cache eviction MUST NOT change catalogRevision.

A schema or visibility change MUST update the affected schemaDigest and catalogRevision. The server then follows the ordinary tools/list_changed behavior for changes to the canonical tools/list surface. If the server's discoverable catalog is larger than tools/list, the extension MUST define a revision-aware catalog-changed notification or require clients to revalidate catalogRevision before using cached descriptors. This notification MUST NOT imply that the model-facing tool definitions changed.

### 8. Errors

The implementation MUST distinguish at least:

- Unknown reference: the toolRef is absent from the caller-visible catalog.
- Stale reference: catalogRevision or schemaDigest no longer matches.
- Not prepared: preparation expired or was declined. The host may retry once or invoke lazily.
- Invalid arguments: the call does not conform to the resolved input schema.
- Not authorized: the caller lacks permission at invocation time.
- Temporarily unavailable: the route or implementation cannot currently execute.

Errors MUST NOT reveal hidden catalog entries or authorization details beyond what the caller may learn through normal tool policy.

## Host API mapping examples

### Stable dispatcher baseline

The host keeps a fixed tool set in every model request:

    search_mcp_tools(query)
    describe_mcp_tool(toolRef)
    mcp_invoke(toolRef, arguments)

Search and describe results are appended as ordinary tool results or messages. Later requests retain the same model-facing tool definitions. The host calls the underlying MCP server through tools/call. A server may perform dynamic boost and preparation internally without changing the model-facing API surface.

### Native append profile

The host starts with the same stable discovery tools. After resolving a candidate, the host may append a provider-native function definition through a documented incremental mechanism. The model can then call that native function, which maps to the same server-scoped toolRef and schemaDigest. If native addition is unavailable, the host uses mcp_invoke.

These are two host presentation modes over the same catalog identity and authorization model. A server does not need to know which mode the host selected.

## Rationale

The proposal treats the server catalog, server dispatch state, and model API tool surface as separate state. This lets a server use predictive boosts without making provider cache behavior depend on its internal activation policy.

The stable dispatcher is the portable baseline because it uses ordinary chat messages and a fixed tools array. Native additions preserve tool-native UX where a provider documents an append mechanism, while keeping provider-specific behavior in the host adapter. The MCP server cannot directly edit a cloud model request, so the protocol must not imply that a server-side activation or notification guarantees a particular provider cache result.

This draft intentionally aligns with the active Progressive Disclosure work rather than reviving a standalone filtering proposal. The experimental repository explores organizing MCP primitives through groups, including a `groups/get` shape. This proposal focuses on cache-preserving exposure and preparation semantics that may complement that work. The group should decide whether these semantics belong in the Groups design, a separate extension, or implementation guidance.

## Backward compatibility

The extension is opt-in. Existing clients continue using tools/list and tools/call. Existing servers can ignore extension methods. Hosts that support only a stable dispatcher can use it without provider-specific API features. The canonical tools/list contract remains unchanged.

Servers MUST NOT silently reinterpret an existing tools/list response based on an unnegotiated search parameter. A later design may map discovery onto a Groups extension or add a filtered-list operation, but it must preserve ordinary tools/list behavior for legacy clients.

## Security implications

Discovery is not authorization. Search, resolution, preparation, and model exposure MUST each respect server and host access policies. The final invocation MUST authenticate and authorize the caller independently of any prior search or preparation.

Tool references MUST be server-scoped and schema-bound. Opaque routing handles, if used, MUST be short-lived and principal/session-bound. A stale schema digest MUST fail closed and require resolution again. Clients MUST treat returned descriptions and schemas as untrusted metadata and retain existing prompt-injection defenses. Provider-native tool names MUST be collision-safe across servers and MUST map to the original server identity.

Preparation MUST NOT bypass destructive-tool approval, safety annotations, audit logging, rate limits, or policy checks. Cache keys and host-side descriptor caches MUST include server identity and authorization scope.

## Backward-compatible migration

1. Servers keep their current tools/list and tools/call behavior.
2. Hosts first adopt stable-dispatch progressive discovery using the existing search and call meta-tools.
3. Servers add catalog references and revision-aware search/resolve support behind an optional capability.
4. Server-side dynamic boosts become preparation hints only and stop causing tools/list mutations during the active conversation.
5. Hosts add provider-native append adapters independently, with stable-dispatch fallback.
6. Once multiple SDKs and clients implement the extension, the sponsoring Working Group may decide whether to promote the contract into the core specification or keep it as an extension.

## Reference implementation and evaluation

The jshookmcp repository is developing an implementation alongside this proposal. Issue [#329](https://github.com/vmoranv/jshookmcp/issues/329) tracks that work and the protocol discussion. The implementation is not part of this proposal-only pull request, and the behavior described here still needs independent validation.

This draft is not yet backed by a multi-SDK interoperable protocol prototype. A formal SEP should include a second independent client or server implementation and conformance scenarios.

The evaluation should compare:

- Stable dispatcher versus full static tool list versus native append.
- Provider-reported cached-token reads and writes where available.
- Tool discovery recall, invocation success, schema-validation failures, and latency.
- Number and size of tools/list_changed events.
- Behavior across history compaction, reconnect, server restart, permission changes, catalog updates, and expired preparation state.

A successful cache-safety scenario should run repeated search, resolution, dynamic boost, preparation, and invocation cycles while asserting that the model-facing tool definitions and their order remain unchanged. A separate mutation scenario should change a canonical schema and verify that catalog revision and ordinary list invalidation occur.

## Alternatives considered

### Re-register every boosted tool

Rejected for the baseline because each exposure changes tools/list and may force the host to rebuild its model-facing tool definitions.

### Keep only an idle-time heuristic

Useful as a migration policy, but it estimates provider cache warmth from server-observed request timing. It cannot reliably know whether the model provider still has a reusable cache entry.

### Put the entire catalog in the model request

Simple and compatible for small catalogs. It defeats progressive discovery for large catalogs and makes dynamic changes more expensive.

### Make provider-native additions mandatory

Rejected because provider APIs differ and some do not support append-only additions. It would make a portable MCP feature depend on vendor-specific request formats.

### Standardize only a query parameter on tools/list

This can reduce the returned list size, but does not define host-side model exposure, stable invocation, activation semantics, or the interaction with prompt caches. It also overlaps with prior SEP-1821 discussion.

## Open questions for the Working Group

1. Should discovery use the proposed tools/search and tools/resolve operations, or should those semantics be expressed through groups/list and groups/get?
2. Should server-side preparation be standardized, or remain an implementation detail because stateless get and host-managed context are simpler?
3. Is a stable dispatcher the normative baseline, or should hosts also be required to support deferred native definitions?
4. Which layer owns the model-facing cache boundary, and what observable contract can MCP make without promising provider cache hits?
5. How should catalog revisions and tool schema digests compose with existing cacheScope, ttlMs, and list_changed semantics?
6. Should provider-native append be a host interoperability profile, a separate Informational SEP, or implementation guidance only?
7. What minimum reference implementation and evaluation evidence will persuade major MCP clients to adopt the flow?

## Upstream positioning

The official SEP process distinguishes an unsponsored public draft from a sponsored SEP. Keep this file in jshookmcp as a repository-side working draft while gathering implementation evidence. An initial discussion was opened in the Core Primitives Working Group coordination repository at [issue #4](https://github.com/modelcontextprotocol/core-primitives-wg/issues/4). The next step is group feedback and a sponsor. After sponsorship, the canonical proposal belongs in `modelcontextprotocol/modelcontextprotocol/seps/` via a draft pull request, using the official template. A draft PR without a sponsor is for open development and is not yet in formal SEP review. If the proposal changes observable protocol behavior, finalization also requires a working prototype and a conformance scenario.

As of 2026-12-02, the roadmap targets March 30, 2027 as the next specification release, replacing the earlier December 2026 target. Its stated 2.5-month soft-freeze rule gives January 15, 2027 as the calculated date. Confirm the exact milestone on the release page before relying on it. Core Maintainer review runs from six months before release until soft freeze. Reaching the March release therefore requires prompt group alignment, sponsorship, prototype evidence, conformance work, and a place in the review queue. This draft does not claim that schedule is achievable. If the published calendar or consensus leaves insufficient time, target a later release.

## References

- MCP SEP Guidelines: [modelcontextprotocol.io/community/sep-guidelines](https://modelcontextprotocol.io/community/sep-guidelines)
- MCP SEP template: [TEMPLATE.md](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/seps/TEMPLATE.md)
- MCP roadmap, progressive discovery and caching: [roadmap.mdx](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/development/roadmap.mdx)
- MCP client best practices, progressive discovery and prompt caching: [client-best-practices.mdx](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/docs/2026-07-28/develop/clients/client-best-practices.mdx)
- Progressive Disclosure experimental repository, maintained by the Primitive Grouping Interest Group: [progressive-disclosure-wg](https://github.com/modelcontextprotocol/progressive-disclosure-wg)
- MCP Core Primitives Working Group repository: [core-primitives-wg](https://github.com/modelcontextprotocol/core-primitives-wg)
- SEP index and current proposal status, including dormant SEP-1821: [plan.modelcontextprotocol.io/seps](https://plan.modelcontextprotocol.io/seps)
- SEP-1821 dynamic tool search discussion: [issue #1821](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/1821)
- Previous SEP-1821 pull request: [PR #1822](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/1822)
