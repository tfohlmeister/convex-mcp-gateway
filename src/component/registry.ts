import { ConvexError, v } from "convex/values";
import type { MutationCtx } from "./_generated/server.js";
import { mutation, query } from "./_generated/server.js";
import { toolKindValidator } from "./schema.js";

const toolReturnValidator = v.object({
  _id: v.id("tools"),
  _creationTime: v.number(),
  name: v.string(),
  description: v.string(),
  kind: toolKindValidator,
  functionHandle: v.string(),
  inputSchema: v.any(),
  outputSchema: v.optional(v.any()),
  authoredInputSchemaJson: v.optional(v.string()),
  authoredOutputSchemaJson: v.optional(v.string()),
  identityArg: v.optional(v.string()),
  mrtrArgs: v.optional(
    v.object({
      idempotencyKey: v.string(),
    }),
  ),
  mrtrGated: v.optional(v.boolean()),
  taskSupport: v.optional(v.union(v.boolean(), v.literal("forbidden"), v.literal("optional"), v.literal("required"))),
  protocolMetadata: v.optional(v.any()),
  metadata: v.optional(v.any()),
});

const resourceReturnValidator = v.object({
  _id: v.id("resources"),
  _creationTime: v.number(),
  uri: v.string(),
  name: v.string(),
  description: v.optional(v.string()),
  mimeType: v.optional(v.string()),
  metadata: v.optional(v.any()),
});

const resourceInputFields = {
  uri: v.string(),
  name: v.string(),
  description: v.optional(v.string()),
  mimeType: v.optional(v.string()),
  metadata: v.optional(v.any()),
};

const resourceInputValidator = v.object(resourceInputFields);

const resourceTemplateReturnValidator = v.object({
  _id: v.id("resourceTemplates"),
  _creationTime: v.number(),
  uriTemplate: v.string(),
  name: v.string(),
  title: v.optional(v.string()),
  description: v.optional(v.string()),
  mimeType: v.optional(v.string()),
  annotations: v.optional(v.any()),
  icons: v.optional(v.any()),
});

const resourceTemplateInputFields = {
  uriTemplate: v.string(),
  name: v.string(),
  title: v.optional(v.string()),
  description: v.optional(v.string()),
  mimeType: v.optional(v.string()),
  annotations: v.optional(v.any()),
  icons: v.optional(v.any()),
};

const resourceTemplateInputValidator = v.object(resourceTemplateInputFields);

/**
 * True when a stored or incoming row is MRTR-gated. Must match the gate
 * the handler applies at call time: reserving `mrtrArgs` gates a row on
 * its own, which is how a host registering straight against the
 * component marks one, and `mrtrGated` is set by the client wrapper.
 * Reading only one of the two would both miss a real gate and reject a
 * legitimate pair.
 */
function isGatedRow(row: {
  mrtrGated?: boolean;
  mrtrArgs?: { idempotencyKey: string };
}): boolean {
  return row.mrtrGated === true || row.mrtrArgs !== undefined;
}

/**
 * A confirmation is worth only as much as the least guarded route to
 * the same Convex function: one function reached through both a gated
 * and an ungated tool lets a caller skip the confirmation entirely.
 *
 * Keyed on `functionHandle`, which is a deterministic identifier for the
 * function path (`function://<id>`): verified against a real backend to
 * be identical across repeated calls and across redeploys, and distinct
 * per function, so two registrations of one function always collide here.
 *
 * Enforced in the component so it holds for every writer, including an
 * older client and a host calling `registry.*` directly. Queries are
 * exempt: a read has no durable side effect to confirm.
 */
async function assertNoGateClash(
  ctx: MutationCtx,
  candidate: {
    name: string;
    kind: "query" | "mutation" | "action";
    functionHandle: string;
    mrtrGated?: boolean;
    mrtrArgs?: { idempotencyKey: string };
  },
  /** The row this upsert replaces, looked up by NAME. */
  existing: { mrtrGated?: boolean; mrtrArgs?: { idempotencyKey: string } } | null,
): Promise<void> {
  const candidateGated = isGatedRow(candidate);

  // An upsert may not weaken an existing gate, whatever it changes
  // alongside: the handler would keep running the hook while dispatching
  // without the idempotency key, so a replay would double-apply. Checked
  // for every kind and against the row found by name, so switching the
  // function handle or the kind cannot slip past it.
  if (existing && isGatedRow(existing) && !candidateGated) {
    throw new ConvexError(
      `MCP tool "${candidate.name}" is registered with an MRTR gate and ` +
        `this registration removes it. Unregister it first if that is ` +
        `intended.`,
    );
  }

  // A read has no durable side effect to confirm, so aliasing one is
  // not a bypass of anything.
  if (candidate.kind === "query") return;
  const rows = await ctx.db
    .query("tools")
    .withIndex("by_functionHandle", (q) =>
      q.eq("functionHandle", candidate.functionHandle),
    )
    .collect();
  const clash = rows.find(
    (row) =>
      row.name !== candidate.name &&
      row.kind !== "query" &&
      isGatedRow(row) !== candidateGated,
  );
  if (clash) {
    throw new ConvexError(
      `MCP tool "${candidate.name}" registers the same Convex function as ` +
        `"${clash.name}" with a different MRTR gate. The ungated name ` +
        `defeats the gate. Gate both, or remove one with unregisterTool ` +
        `(replaceTools rewrites the whole catalog at once and can change ` +
        `both together).`,
    );
  }
}

export const registerTool = mutation({
  args: {
    name: v.string(),
    description: v.string(),
    kind: toolKindValidator,
    functionHandle: v.string(),
    inputSchema: v.any(),
    outputSchema: v.optional(v.any()),
    authoredInputSchemaJson: v.optional(v.string()),
    authoredOutputSchemaJson: v.optional(v.string()),
    identityArg: v.optional(v.string()),
    mrtrArgs: v.optional(
      v.object({
        idempotencyKey: v.string(),
      }),
    ),
    mrtrGated: v.optional(v.boolean()),
    taskSupport: v.optional(v.union(v.boolean(), v.literal("forbidden"), v.literal("optional"), v.literal("required"))),
    protocolMetadata: v.optional(v.any()),
    metadata: v.optional(v.any()),
  },
  returns: v.id("tools"),
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("tools")
      .withIndex("by_name", (q) => q.eq("name", args.name))
      .unique();

    await assertNoGateClash(ctx, args, existing);

    if (existing) {
      // db.replace (not patch) so an upsert that omits an optional field
      // (e.g. `metadata`) clears any stale value rather than silently
      // preserving it. Stale `metadata` is load-bearing because it feeds
      // the host authorizer's scope/role decisions.
      await ctx.db.replace("tools", existing._id, args);
      return existing._id;
    }

    return await ctx.db.insert("tools", args);
  },
});

export const registerResource = mutation({
  args: resourceInputFields,
  returns: v.id("resources"),
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("resources")
      .withIndex("by_uri", (q) => q.eq("uri", args.uri))
      .unique();

    if (existing) {
      await ctx.db.replace("resources", existing._id, args);
      return existing._id;
    }

    return await ctx.db.insert("resources", args);
  },
});

export const unregisterResource = mutation({
  args: { uri: v.string() },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("resources")
      .withIndex("by_uri", (q) => q.eq("uri", args.uri))
      .unique();
    if (!existing) return false;
    await ctx.db.delete("resources", existing._id);
    return true;
  },
});

export const listResources = query({
  args: {},
  returns: v.array(resourceReturnValidator),
  handler: async (ctx) => {
    return await ctx.db.query("resources").collect();
  },
});

export const getResource = query({
  args: { uri: v.string() },
  returns: v.union(resourceReturnValidator, v.null()),
  handler: async (ctx, args) => {
    const resource = await ctx.db
      .query("resources")
      .withIndex("by_uri", (q) => q.eq("uri", args.uri))
      .unique();
    return resource ?? null;
  },
});

export const unregisterTool = mutation({
  args: { name: v.string() },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("tools")
      .withIndex("by_name", (q) => q.eq("name", args.name))
      .unique();
    if (!existing) return false;
    await ctx.db.delete("tools", existing._id);
    return true;
  },
});

export const listTools = query({
  args: {},
  returns: v.array(toolReturnValidator),
  handler: async (ctx) => {
    return await ctx.db.query("tools").collect();
  },
});

export const getTool = query({
  args: { name: v.string() },
  returns: v.union(toolReturnValidator, v.null()),
  handler: async (ctx, args) => {
    const tool = await ctx.db
      .query("tools")
      .withIndex("by_name", (q) => q.eq("name", args.name))
      .unique();
    return tool ?? null;
  },
});

export const clearAllTools = mutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const tools = await ctx.db.query("tools").collect();
    for (const tool of tools) {
      await ctx.db.delete("tools", tool._id);
    }
    // Also drop the declarative fingerprint: otherwise a later `initialize`
    // would see a matching fingerprint and skip the sync, leaving the
    // registry permanently empty after a clear.
    await putConfigFingerprint(ctx, "toolsFingerprint", undefined);
    return null;
  },
});

export const clearAllResources = mutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const resources = await ctx.db.query("resources").collect();
    for (const resource of resources) {
      await ctx.db.delete("resources", resource._id);
    }
    await putConfigFingerprint(ctx, "resourcesFingerprint", undefined);
    return null;
  },
});

export const replaceResources = mutation({
  args: {
    resources: v.array(resourceInputValidator),
    fingerprint: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const incomingUris = new Set(args.resources.map((r) => r.uri));
    if (incomingUris.size !== args.resources.length) {
      const seen = new Set<string>();
      const dupes: string[] = [];
      for (const r of args.resources) {
        if (seen.has(r.uri)) dupes.push(r.uri);
        seen.add(r.uri);
      }
      throw new ConvexError(
        `replaceResources received duplicate resource URIs: ${dupes.join(", ")}`,
      );
    }

    const existing = await ctx.db.query("resources").collect();
    for (const resource of existing) {
      if (!incomingUris.has(resource.uri)) {
        await ctx.db.delete("resources", resource._id);
      }
    }
    for (const incoming of args.resources) {
      const existingRow = await ctx.db
        .query("resources")
        .withIndex("by_uri", (q) => q.eq("uri", incoming.uri))
        .unique();
      if (existingRow) {
        await ctx.db.replace("resources", existingRow._id, incoming);
      } else {
        await ctx.db.insert("resources", incoming);
      }
    }

    await putConfigFingerprint(ctx, "resourcesFingerprint", args.fingerprint);
    return null;
  },
});

// -------------------------------------------------------------------
// Resource templates (RFC 6570). The template counterpart of the
// `resources` registry above: persists catalog metadata only (never the
// read handler/matcher) and is reconciled from the declarative
// `resourceTemplates` option via `templatesFingerprint`.
// -------------------------------------------------------------------

export const registerResourceTemplate = mutation({
  args: resourceTemplateInputFields,
  returns: v.id("resourceTemplates"),
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("resourceTemplates")
      .withIndex("by_uriTemplate", (q) => q.eq("uriTemplate", args.uriTemplate))
      .unique();
    if (existing) {
      await ctx.db.replace("resourceTemplates", existing._id, args);
      return existing._id;
    }
    return await ctx.db.insert("resourceTemplates", args);
  },
});

export const unregisterResourceTemplate = mutation({
  args: { uriTemplate: v.string() },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("resourceTemplates")
      .withIndex("by_uriTemplate", (q) => q.eq("uriTemplate", args.uriTemplate))
      .unique();
    if (!existing) return false;
    await ctx.db.delete("resourceTemplates", existing._id);
    return true;
  },
});

export const listResourceTemplates = query({
  args: {},
  returns: v.array(resourceTemplateReturnValidator),
  handler: async (ctx) => {
    return await ctx.db.query("resourceTemplates").collect();
  },
});

export const clearAllResourceTemplates = mutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const templates = await ctx.db.query("resourceTemplates").collect();
    for (const template of templates) {
      await ctx.db.delete("resourceTemplates", template._id);
    }
    await putConfigFingerprint(ctx, "templatesFingerprint", undefined);
    return null;
  },
});

export const replaceResourceTemplates = mutation({
  args: {
    templates: v.array(resourceTemplateInputValidator),
    fingerprint: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const incomingTemplates = new Set(args.templates.map((t) => t.uriTemplate));
    if (incomingTemplates.size !== args.templates.length) {
      const seen = new Set<string>();
      const dupes: string[] = [];
      for (const t of args.templates) {
        if (seen.has(t.uriTemplate)) dupes.push(t.uriTemplate);
        seen.add(t.uriTemplate);
      }
      throw new ConvexError(
        `replaceResourceTemplates received duplicate uriTemplates: ${dupes.join(", ")}`,
      );
    }

    const existing = await ctx.db.query("resourceTemplates").collect();
    for (const template of existing) {
      if (!incomingTemplates.has(template.uriTemplate)) {
        await ctx.db.delete("resourceTemplates", template._id);
      }
    }
    for (const template of args.templates) {
      const existingRow = await ctx.db
        .query("resourceTemplates")
        .withIndex("by_uriTemplate", (q) =>
          q.eq("uriTemplate", template.uriTemplate),
        )
        .unique();
      if (existingRow) {
        await ctx.db.replace("resourceTemplates", existingRow._id, template);
      } else {
        await ctx.db.insert("resourceTemplates", template);
      }
    }

    await putConfigFingerprint(ctx, "templatesFingerprint", args.fingerprint);
    return null;
  },
});

export const getResourceTemplatesFingerprint = query({
  args: {},
  returns: v.union(v.string(), v.null()),
  handler: async (ctx) => {
    const row = await ctx.db.query("config").unique();
    return row?.templatesFingerprint ?? null;
  },
});

/**
 * Replace the entire registry atomically: any tool currently in the table
 * whose name is not in `tools` is deleted, and the named tools are upserted.
 * Runs in one Convex mutation, so concurrent `tools/list` and `tools/call`
 * never observe a partial swap. db.replace ensures omitted optional fields
 * (e.g. `metadata`) are cleared rather than silently kept from a prior
 * registration.
 */
export const replaceTools = mutation({
  args: {
    tools: v.array(
      v.object({
        name: v.string(),
        description: v.string(),
        kind: toolKindValidator,
        functionHandle: v.string(),
        inputSchema: v.any(),
        outputSchema: v.optional(v.any()),
        authoredInputSchemaJson: v.optional(v.string()),
        authoredOutputSchemaJson: v.optional(v.string()),
        identityArg: v.optional(v.string()),
        mrtrArgs: v.optional(
          v.object({
            idempotencyKey: v.string(),
          }),
        ),
        mrtrGated: v.optional(v.boolean()),
        taskSupport: v.optional(v.union(v.boolean(), v.literal("forbidden"), v.literal("optional"), v.literal("required"))),
        protocolMetadata: v.optional(v.any()),
        metadata: v.optional(v.any()),
      }),
    ),
    /**
     * Fingerprint of the declarative source list, stored so a later
     * `initialize` can skip re-syncing when nothing changed. Omitted by
     * the imperative `register` path, which clears it so a subsequent
     * declarative sync always re-applies.
     */
    fingerprint: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    // Reject duplicate names in the input array. Without this check,
    // a typo registering two tools with the same name silently
    // last-wins (the second overwrites the first), defeating the
    // declarative "this is the full registry" semantics this
    // mutation exists to provide.
    const incomingNames = new Set(args.tools.map((t) => t.name));
    if (incomingNames.size !== args.tools.length) {
      const seen = new Set<string>();
      const dupes: string[] = [];
      for (const t of args.tools) {
        if (seen.has(t.name)) dupes.push(t.name);
        seen.add(t.name);
      }
      throw new ConvexError(
        `replaceTools received duplicate tool names: ${dupes.join(", ")}`,
      );
    }
    // Gate consistency within the incoming catalog. The whole list
    // lands atomically, so it is checked here rather than per row, and
    // it is checked in the component so it holds for an older client or
    // a host writing to the registry directly.
    const gateByHandle = new Map<
      string,
      { gated: string[]; open: string[] }
    >();
    for (const tool of args.tools) {
      if (tool.kind === "query") continue;
      const entry = gateByHandle.get(tool.functionHandle) ?? {
        gated: [],
        open: [],
      };
      (isGatedRow(tool) ? entry.gated : entry.open).push(tool.name);
      gateByHandle.set(tool.functionHandle, entry);
    }
    for (const entry of gateByHandle.values()) {
      if (entry.gated.length > 0 && entry.open.length > 0) {
        throw new ConvexError(
          `replaceTools received one Convex function behind both a gated ` +
            `and an ungated tool: ${entry.gated.join(", ")} require ` +
            `confirmation, but ${entry.open.join(", ")} do not. The ` +
            `ungated name defeats the gate.`,
        );
      }
    }
    const existing = await ctx.db.query("tools").collect();
    for (const tool of existing) {
      if (!incomingNames.has(tool.name)) {
        await ctx.db.delete("tools", tool._id);
      }
    }
    for (const incoming of args.tools) {
      const existingRow = await ctx.db
        .query("tools")
        .withIndex("by_name", (q) => q.eq("name", incoming.name))
        .unique();
      if (existingRow) {
        await ctx.db.replace("tools", existingRow._id, incoming);
      } else {
        await ctx.db.insert("tools", incoming);
      }
    }
    // Persist (or clear) the declarative fingerprint without disturbing the
    // OAuth fields. `args.fingerprint` being undefined clears it, and the
    // imperative-register path invalidating any prior declarative sync.
    await putConfigFingerprint(ctx, "toolsFingerprint", args.fingerprint);
    return null;
  },
});

/**
 * Fingerprint of the declarative tool catalog last synced via the
 * `tools` option, or `null` if never synced that way. The host compares
 * it against the current list's fingerprint to decide whether an
 * `initialize` needs to rewrite the registry.
 */
export const getToolsFingerprint = query({
  args: {},
  returns: v.union(v.string(), v.null()),
  handler: async (ctx) => {
    const row = await ctx.db.query("config").unique();
    return row?.toolsFingerprint ?? null;
  },
});

export const getResourcesFingerprint = query({
  args: {},
  returns: v.union(v.string(), v.null()),
  handler: async (ctx) => {
    const row = await ctx.db.query("config").unique();
    return row?.resourcesFingerprint ?? null;
  },
});

/**
 * Singleton-config helper. Each field follows the same rule:
 *   undefined → don't change
 *   null      → clear
 *   value     → set
 *
 * Reads the current row, applies the patch, and writes via db.replace so
 * field-clearing is reliable (db.patch treats undefined as "no change",
 * which silently keeps stale values).
 */
async function patchConfigRow(
  ctx: MutationCtx,
  patch: {
    authServerUrl?: string | null;
    resourceUrl?: string | null;
  },
): Promise<void> {
  const existing = await ctx.db.query("config").unique();
  function apply<T>(
    supplied: T | null | undefined,
    current: T | undefined,
  ): T | undefined {
    if (supplied === undefined) return current;
    if (supplied === null) return undefined;
    return supplied;
  }
  const next = {
    authServerUrl: apply(patch.authServerUrl, existing?.authServerUrl),
    resourceUrl: apply(patch.resourceUrl, existing?.resourceUrl),
    // Preserve the declarative fingerprints across OAuth-config writes so
    // changing OAuth settings doesn't force a registry re-sync.
    toolsFingerprint: existing?.toolsFingerprint,
    resourcesFingerprint: existing?.resourcesFingerprint,
    templatesFingerprint: existing?.templatesFingerprint,
  };
  if (existing) {
    await ctx.db.replace("config", existing._id, next);
  } else {
    await ctx.db.insert("config", next);
  }
}

/**
 * Set exactly one declarative fingerprint (`undefined` clears it) on the
 * singleton config row, preserving the OAuth fields and the other two
 * fingerprints unless they hold a legacy value (below). The single source of truth for the `replace*`/`clearAll*`
 * config writes, so adding a future fingerprint touches only this helper.
 * No-ops when the value is already current (so clearing an unset fingerprint
 * never writes), matching the prior hand-written call sites.
 *
 * Every write also drops a legacy raw-JSON value (see `isLegacyFingerprint`)
 * from the other two fields, so the row only shrinks on its first write after
 * an upgrade. Keeping it would let a legacy row already close to the 1 MiB
 * document limit grow past it when this field's value is longer than the one
 * it replaces, failing every sync before the large field gets its turn.
 * Dropping it costs nothing: a legacy value never matches a digest, so its own
 * catalog re-syncs on the next sync either way.
 */
async function putConfigFingerprint(
  ctx: MutationCtx,
  field: "toolsFingerprint" | "resourcesFingerprint" | "templatesFingerprint",
  value: string | undefined,
): Promise<void> {
  const cfg = await ctx.db.query("config").unique();
  if (!cfg) {
    if (value === undefined) return;
    await ctx.db.insert("config", { [field]: value });
    return;
  }
  if (cfg[field] === value) return;
  await ctx.db.replace("config", cfg._id, {
    authServerUrl: cfg.authServerUrl,
    resourceUrl: cfg.resourceUrl,
    authorizerHandle: cfg.authorizerHandle,
    toolsFingerprint: withoutLegacy(cfg.toolsFingerprint),
    resourcesFingerprint: withoutLegacy(cfg.resourcesFingerprint),
    templatesFingerprint: withoutLegacy(cfg.templatesFingerprint),
    [field]: value,
  });
}

/**
 * A fingerprint as stored by releases up to 2.1.1: the normalized catalog
 * JSON itself rather than the `sha256:` digest the client stores now. Tools
 * serialized as `{"resolver":...}`, resources and templates as an array of
 * objects or `[]`. Matched on that exact shape so an opaque fingerprint a
 * host passes to `replace*` itself is kept.
 */
function isLegacyFingerprint(value: string): boolean {
  return (
    value.startsWith('{"resolver":') ||
    value.startsWith('[{"uri') ||
    value === "[]"
  );
}

function withoutLegacy(value: string | undefined): string | undefined {
  return value !== undefined && isLegacyFingerprint(value) ? undefined : value;
}

/**
 * Set or clear the OAuth 2.1 protected-resource metadata: the
 * authorization-server URL and (optionally) the canonical resource URL
 * exposed via the protected-resource discovery endpoint.
 *
 * `set` semantics: each call fully specifies the OAuth config.
 *   - `authServerUrl: null` disables OAuth entirely (also clears `resourceUrl`).
 *   - Omitted `resourceUrl` resets to "auto-derive from request".
 *
 * Both URLs are validated with `new URL(...)` at write time so a typo
 * fails loudly here instead of crashing the 401 path much later.
 */
export const setOAuthConfig = mutation({
  args: {
    authServerUrl: v.union(v.string(), v.null()),
    resourceUrl: v.optional(v.union(v.string(), v.null())),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    if (args.authServerUrl !== null) {
      assertAbsoluteUrl("authServerUrl", args.authServerUrl);
    }
    if (args.resourceUrl !== undefined && args.resourceUrl !== null) {
      assertAbsoluteUrl("resourceUrl", args.resourceUrl);
    }

    if (args.authServerUrl === null) {
      // Clearing the auth server disables OAuth; resourceUrl alone is
      // meaningless and would surface stale config to the discovery
      // endpoint, so clear both.
      await patchConfigRow(ctx, {
        authServerUrl: null,
        resourceUrl: null,
      });
      return null;
    }

    await patchConfigRow(ctx, {
      authServerUrl: args.authServerUrl,
      // Omitted `resourceUrl` resets to auto-derive (cleared); explicit
      // null also clears; explicit value sets.
      resourceUrl:
        args.resourceUrl === undefined || args.resourceUrl === null
          ? null
          : args.resourceUrl,
    });
    return null;
  },
});

function assertAbsoluteUrl(field: string, value: string): void {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ConvexError(
      `${field} must be a valid absolute URL, got: ${value}`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConvexError(
      `${field} must use http or https, got: ${parsed.protocol}`,
    );
  }
}

export const getOAuthConfig = query({
  args: {},
  returns: v.union(
    v.object({
      authServerUrl: v.string(),
      resourceUrl: v.union(v.string(), v.null()),
    }),
    v.null(),
  ),
  handler: async (ctx) => {
    const row = await ctx.db.query("config").unique();
    if (!row?.authServerUrl) return null;
    return {
      authServerUrl: row.authServerUrl,
      resourceUrl: row.resourceUrl ?? null,
    };
  },
});
