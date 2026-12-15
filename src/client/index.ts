import {
  createFunctionHandle,
  getFunctionName,
  type FunctionArgs,
  type FunctionReference,
  type FunctionReturnType,
} from "convex/server";
import type {
  GenericValidator,
  Infer,
  ObjectType,
  PropertyValidators,
} from "convex/values";
import type { ComponentApi } from "../component/_generated/component.js";
import {
  buildResourceUrl,
  convexValidatorToJsonSchema,
  prepareSchemaForStorage,
  schemaFromStorage,
  resolveJsonSchemaBounded,
  resourcePathFromWellKnownRequest,
  SCHEMA_MAX_RESOLVED_BYTES,
  SCHEMA_RESOLVER_VERSION,
  utf8ByteLength,
  type McpBeforeCallHandler,
  type McpCaller,
  type McpIcon,
  type McpToolAnnotations,
  type McpToolDefinition,
  type McpToolKind,
  type McpToolRegistration,
  type McpToolSecurityScheme,
  mcpTaskSupportLevel,
} from "../shared.js";
import {
  describeIconsProblem,
  describePromptProblem,
  describeResourceProblem,
  describeResourceTemplateProblem,
  describeToolHeaderSchemaProblem,
  pickPromptFields,
  pickTemplateFields,
  handleMcpRequest as handleMcpRequestImpl,
  type HandleMcpRequestOptions,
  type McpHandlerCtx,
  type McpPrompt,
  type McpPromptGetHandler,
  type McpPromptProvider,
  type McpResource,
  type McpResourceContent,
  type McpResourceCaller,
  type McpResourceProvider,
  type McpResourceTemplate,
  type McpResourceTemplateProvider,
  type McpResourceTemplateReadHandler,
} from "./mcp-handler.js";

export type {
  JsonSchema,
  McpAuthorizerArgs,
  McpAuthorizerDecision,
  McpAuthorizerHandler,
  McpBeforeCallArgs,
  McpBeforeCallHandler,
  McpBeforeCallResult,
  McpBeforeResourceReadArgs,
  McpBeforeResourceReadHandler,
  McpBeforeResourceReadResult,
  McpCaller,
  McpCompleteCallResult,
  McpCompleteReadResult,
  McpDeclineReadResult,
  McpHostCallbackCtx,
  McpIcon,
  McpInputRequiredFallback,
  McpInputRequiredResult,
  McpServerInfo,
  McpToolAnnotations,
  McpToolDefinition,
  McpToolFunctionReference,
  McpToolKind,
  McpMrtrArgs,
  McpToolRegistration,
  McpToolSecurityScheme,
} from "../shared.js";
export type {
  HandleMcpRequestOptions,
  McpAllowedOriginsOption,
  McpCorsOption,
  McpHandlerCtx,
  McpMrtrOptions,
  McpIdentityResolver,
  McpAnonymousResourceAuthorizerArgs,
  McpCallerIdentity,
  McpIdentifiedResourceAuthorizerArgs,
  McpAnonymousPromptAuthorizerArgs,
  McpIdentifiedPromptAuthorizerArgs,
  McpPrompt,
  McpPromptArgument,
  McpPromptAuthorizerArgs,
  McpPromptAuthorizerHandler,
  McpPromptCaller,
  McpPromptContent,
  McpPromptGetHandler,
  McpPromptMessage,
  McpPromptOperation,
  McpPromptProvider,
  McpPromptResult,
  McpResourceAuditOption,
  McpResourceAuthorizerArgs,
  McpResourceAuthorizerHandler,
  McpResource,
  McpResourceAnnotations,
  McpResourceCaller,
  McpResourceContent,
  McpResourceOperation,
  McpResourceProvider,
  McpResourceTemplate,
  McpResourceTemplateProvider,
  McpResourceTemplateReadHandler,
  McpTaskContext,
  McpTaskExecutor,
  McpTasksOptions,
} from "./mcp-handler.js";
export {
  completeCall,
  completeRead,
  declineRead,
  inputRequired,
} from "../shared.js";
export {
  buildProtectedResourceMetadataUrl,
  buildResourceUrl,
  convexValidatorToJsonSchema,
  mcpCallerValidator,
  resourcePathFromWellKnownRequest,
} from "../shared.js";

export type RunQueryCtx = {
  runQuery: <Query extends FunctionReference<"query", "internal" | "public">>(
    query: Query,
    args: FunctionArgs<Query>,
  ) => Promise<FunctionReturnType<Query>>;
};

export type RunMutationCtx = RunQueryCtx & {
  runMutation: <
    Mutation extends FunctionReference<"mutation", "internal" | "public">,
  >(
    mutation: Mutation,
    args: FunctionArgs<Mutation>,
  ) => Promise<FunctionReturnType<Mutation>>;
};

export type McpResourceReadHandler = (
  ctx: McpHandlerCtx,
  args: {
    uri: string;
    /**
     * `null` only on a mount that set `anonymousResources`, and only for a
     * resource its `authorizeResource` allowed anonymously. Every other
     * mount calls this with a principal, as before the option existed.
     */
    identity: McpResourceCaller;
  },
) => Promise<McpResourceContent[]>;

/**
 * Catalog metadata persisted in the component registry. Intentionally
 * narrower than {@link McpResource}: the registry stores only stable
 * catalog fields (see the component schema), so the richer list-response
 * fields (`title`, `annotations`, `size`) are **runtime-only** and are not
 * accepted here. They are still served from a resource provider's `list`
 * output; they just aren't persisted.
 */
export type McpResourceDescriptor = {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
  metadata?: Record<string, unknown>;
};

export type McpResourceRegistration = McpResourceProvider & {
  resource: McpResourceDescriptor;
};

export type McpResourceConfig = McpResource & {
  /**
   * Free-form metadata stored alongside the registry descriptor (never sent
   * to clients). The component does not inspect it.
   */
  metadata?: Record<string, unknown>;
  /**
   * Read this concrete resource. The gateway only calls this handler when
   * `resources/read` requests `uri`, so handlers can focus on loading content
   * and applying any resource-specific checks.
   */
  read: McpResourceReadHandler;
};

type ToolFunctionReference<Kind extends McpToolKind> = FunctionReference<
  Kind,
  "internal" | "public",
  any,
  any
>;

type AnyToolFunctionReference = ToolFunctionReference<McpToolKind>;

/**
 * Args validators must produce exactly the function's expected args.
 * If they don't, TypeScript surfaces a `_typeMismatch` error on the config
 * object that makes the failing field obvious.
 */
type ValidateArgs<
  Ref extends AnyToolFunctionReference,
  ArgsV,
> = ArgsV extends PropertyValidators
  ? ObjectType<ArgsV> extends FunctionArgs<Ref>
    ? FunctionArgs<Ref> extends ObjectType<ArgsV>
      ? unknown
      : {
          _typeMismatch: "args validator does not match the function's expected arguments";
          expected: FunctionArgs<Ref>;
          received: ObjectType<ArgsV>;
        }
    : {
        _typeMismatch: "args validator does not match the function's expected arguments";
        expected: FunctionArgs<Ref>;
        received: ObjectType<ArgsV>;
      }
  : { _typeMismatch: "args must be a Convex property validators object" };

/**
 * Mirror of `ValidateArgs` for the optional `returns:` validator.
 * When the host omits `returns`, ReturnsV resolves to `undefined` and
 * validation is bypassed (no constraint). When provided, the validator's
 * inferred type must equal the function's actual return type, drift
 * between them surfaces as a `_typeMismatch` on the config object.
 */
type ValidateReturns<
  Ref extends AnyToolFunctionReference,
  ReturnsV,
> = ReturnsV extends undefined
  ? unknown
  : ReturnsV extends GenericValidator
    ? Infer<ReturnsV> extends FunctionReturnType<Ref>
      ? FunctionReturnType<Ref> extends Infer<ReturnsV>
        ? unknown
        : {
            _typeMismatch: "returns validator does not match the function's return type";
            expected: FunctionReturnType<Ref>;
            received: Infer<ReturnsV>;
          }
      : {
          _typeMismatch: "returns validator does not match the function's return type";
          expected: FunctionReturnType<Ref>;
          received: Infer<ReturnsV>;
        }
    : { _typeMismatch: "returns must be a Convex validator" };

/**
 * Keys of `ArgsV` whose validator accepts the injected caller identity
 * (`McpCaller`). `identityArg` is constrained to these, so it can only
 * point at an argument the underlying Convex function actually accepts:
 * naming an arg of the wrong type (e.g. `v.string()`) or one that does
 * not exist is a compile error, not a runtime surprise. When no arg
 * accepts a caller, this is `never`, so `identityArg` cannot be set
 * until you declare one with `mcpCallerValidator`.
 */
type McpCallerArgKeys<ArgsV extends PropertyValidators> = {
  [K in keyof ArgsV]: McpCaller extends Infer<ArgsV[K]> ? K : never;
}[keyof ArgsV] &
  string;

type McpArgKey<ArgsV extends PropertyValidators> = keyof ArgsV & string;

interface McpToolConfigBase<
  Ref extends AnyToolFunctionReference,
  ArgsV extends PropertyValidators,
  ReturnsV extends GenericValidator | undefined = undefined,
> {
  name: string;
  description: string;
  fn: Ref;
  args: ArgsV;
  /**
   * Optional Convex return-validator. When set, the tool advertises an
   * MCP `outputSchema` and every `tools/call` response includes a
   * `structuredContent` field with the typed value alongside the
   * text-JSON `content` block (per MCP 2025-06-18).
   *
   * Type-checked against `FunctionReturnType<typeof fn>` at compile
   * time, so a drift between the registered Convex function and the
   * MCP-advertised return shape can't ship undetected.
   *
   * Bytes (`v.bytes()`) are intentionally NOT supported in the first
   * cut, the JSON-Schema mapping is fine but base64-encoding the
   * runtime value in `structuredContent` adds enough nuance that we
   * defer it until there's demand.
   */
  returns?: ReturnsV;
  /**
   * Name of an `args` key the gateway fills server-side with the
   * resolved caller identity (`{ subject, claims }`) instead of taking
   * it from the client. Declare that key with `mcpCallerValidator` so
   * the compile-time `args` check still matches the function. The key
   * is excluded from the advertised `inputSchema`, stripped from
   * caller-supplied arguments (no spoofing), and injected from the
   * identity resolved at the gateway boundary right before dispatch.
   *
   * Use this for identity-scoped tools: Convex strips `ctx.auth` across
   * the component boundary, so a dispatched tool function cannot read
   * the caller from the token. `identityArg` is the supported channel.
   * Calls with no resolved identity are rejected as `Unauthorized`
   * before dispatch, so the tool never runs unscoped.
   */
  identityArg?: McpCallerArgKeys<ArgsV>;
  /**
   * Name of the argument the gateway fills with the MRTR continuation's
   * stable idempotency key when a verified retry continues to dispatch,
   * and with the task row's own key when the tool is run by the BUILT-IN
   * task executor. A host executor (`tasks.execute`) gets no injection:
   * it must thread `task.idempotencyKey` through itself.
   * Removed from the public schema and stripped from client requests.
   * Requires `beforeCall`; distinct from `identityArg`. Required for
   * `defineMcpMutation` / `defineMcpAction` tools that use `beforeCall`,
   * since a replayed continuation dispatches again; optional only for
   * queries, which have no durable side effect to deduplicate. (The same
   * rule is what makes a `taskSupport` mutation/action with a hook carry
   * the key its deferred run is deduped on; `taskSupport` itself is not
   * separately validated.)
   */
  mrtrArgs?: {
    idempotencyKey: McpArgKey<ArgsV>;
  };
  /**
   * Host-side MRTR state machine, run before the underlying Convex
   * function on the first call AND on every verified continuation
   * (which additionally carries the decoded `state`, the client's
   * untrusted `inputResponses`, the stable `idempotencyKey`, and the
   * `round` number). Return `inputRequired()` for another round, optionally
   * with `onUnsupported` for clients that cannot satisfy its capabilities,
   * `completeCall()` to end the call without dispatching (e.g. a
   * declined confirmation), or `null`/`undefined` to continue to the
   * Convex function, which stays MCP-unaware.
   *
   * Composes with `taskSupport`: for a task-augmented call the hook runs
   * at task-creation time, so no durable task exists until it approves.
   */
  beforeCall?: McpBeforeCallHandler;
  /**
   * Opt-in MCP Tasks support. When `true` and the host configures the
   * `tasks` option of `handleMcpRequest`, a modern client may invoke
   * this tool as a task-augmented `tools/call` and poll `tasks/get`.
   * The function then runs *after* the HTTP request, so it must be safe
   * to defer and must persist the gateway-issued idempotency key around
   * its side effect (see docs/tasks.md).
   */
  taskSupport?: boolean | "forbidden" | "optional" | "required";
  /** Optional display title advertised in `tools/list`. */
  title?: string;
  /** MCP behavior hints advertised in `tools/list`. */
  annotations?: McpToolAnnotations;
  /** Client-specific protocol metadata advertised in `tools/list`. */
  _meta?: Record<string, unknown>;
  /** Authentication schemes advertised in `tools/list`. */
  securitySchemes?: McpToolSecurityScheme[];
  /**
   * Icons a client may display next to this tool. Advertised verbatim in
   * `tools/list`; the gateway never dereferences an icon `src`.
   */
  icons?: McpIcon[];
  /**
   * Free-form metadata stored alongside the tool registration. The
   * component never inspects this; it is surfaced to the host's
   * authorize callback as `args.toolMetadata` so per-tool scope/role
   * checks stay declarative. Use whatever shape your callback expects,
   * e.g. `{ scopes: ["finance:read"], roles: [...] }`.
   */
  metadata?: Record<string, unknown>;
}

/**
 * MCP tool names must match `^[a-zA-Z0-9_-]{1,64}$` (letters, digits,
 * underscore, hyphen; 1-64 chars). Some clients, notably claude.ai's
 * frontend, reject the entire tool list with a validation error
 * when any single name violates this, even for tools the caller
 * never invokes. The MCP spec itself doesn't pin this regex, but
 * it's the de-facto-enforced pattern across the major clients.
 *
 * Common gotcha: dotted names like `notes.list` or `invoices.create`
 * (mirroring Convex's `api.notes.list` reference style) fail.
 * Use `notes_list` / `invoices_create` instead.
 */
const MCP_TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

function build<
  Kind extends McpToolKind,
  Ref extends ToolFunctionReference<Kind>,
  ArgsV extends PropertyValidators,
  ReturnsV extends GenericValidator | undefined,
>(
  kind: Kind,
  config: McpToolConfigBase<Ref, ArgsV, ReturnsV>,
): McpToolDefinition & { fn: Ref; kind: Kind } {
  if (!MCP_TOOL_NAME_PATTERN.test(config.name)) {
    throw new Error(
      `MCP tool name "${config.name}" violates the required pattern ` +
        `${MCP_TOOL_NAME_PATTERN.source}. Allowed: letters, digits, ` +
        `underscore, hyphen; 1-64 chars. Dotted names like ` +
        `"namespace.tool" are not allowed by most MCP clients, ` +
        `use "namespace_tool" instead.`,
    );
  }
  if (
    config.identityArg !== undefined &&
    !(config.identityArg in config.args)
  ) {
    throw new Error(
      `identityArg "${config.identityArg}" is not a key of args for tool ` +
        `"${config.name}".`,
    );
  }
  // Gateway-injected arguments are never part of the client contract.
  const injectedArgs = [
    ...(config.identityArg !== undefined ? [config.identityArg] : []),
    ...(config.mrtrArgs !== undefined
      ? [config.mrtrArgs.idempotencyKey]
      : []),
  ];
  for (const arg of injectedArgs) {
    if (arg === config.identityArg) continue;
    if (!(arg in config.args)) {
      throw new Error(
        `Gateway-injected arg "${arg}" is not a key of args for tool ` +
          `"${config.name}".`,
      );
    }
  }
  if (new Set(injectedArgs).size !== injectedArgs.length) {
    throw new Error(
      `Gateway-injected args must be distinct for tool "${config.name}".`,
    );
  }
  // The key is only ever injected on a hook-approved continuation, so it
  // is meaningless without the hook. The inverse is fine: a hook that
  // only confirms (or completes calls itself) needs no injected key.
  if (config.beforeCall === undefined && config.mrtrArgs !== undefined) {
    throw new Error(`mrtrArgs requires beforeCall for tool "${config.name}".`);
  }
  // A redeemed continuation can come back as an idempotent "replay"
  // (byte-identical re-send), and a replay re-runs the hook and
  // dispatches again. For a query that is harmless; for a mutation or
  // action it repeats the side effect unless the tool can recognize the
  // retry, which is exactly what the chain's idempotency key is for.
  // Require it rather than trust every host to notice.
  if (
    config.beforeCall !== undefined &&
    config.mrtrArgs === undefined &&
    kind !== "query"
  ) {
    throw new Error(
      `beforeCall requires mrtrArgs for ${kind} tool "${config.name}", ` +
        `because a replayed continuation dispatches again and the ` +
        `idempotency key is how the tool deduplicates it. Declare an ` +
        `optional key argument, or use defineMcpQuery if the tool has no ` +
        `durable side effect. A hook that never returns null never ` +
        `dispatches, but that cannot be checked here, so declare the key ` +
        `and leave it unused.`,
    );
  }
  // The key is not injected on every path: a first-call approval (hook
  // returns null) and every legacy dispatch run WITHOUT it, while a
  // continuation that dispatches and a component-executed task run always
  // carry it. So its validator must be optional or the Convex function
  // rejects the calls that omit it. Enforce it here rather than let the
  // tool fail at runtime with an ArgumentValidationError.
  if (config.mrtrArgs !== undefined) {
    const keyValidator = (config.args as Record<string, GenericValidator>)[
      config.mrtrArgs.idempotencyKey
    ];
    if (keyValidator?.isOptional !== "optional") {
      throw new Error(
        `mrtrArgs.idempotencyKey "${config.mrtrArgs.idempotencyKey}" must be ` +
          `an optional validator (v.optional(...)) for tool "${config.name}", ` +
          `because it is absent on first-call and legacy dispatches.`,
      );
    }
  }
  const clientArgs: PropertyValidators = { ...config.args };
  for (const arg of injectedArgs) {
    delete (clientArgs as Record<string, unknown>)[arg];
  }
  return {
    name: config.name,
    description: config.description,
    kind,
    fn: config.fn,
    functionReference: config.fn,
    inputSchema: convexValidatorToJsonSchema(clientArgs),
    ...(config.returns !== undefined
      ? { outputSchema: convexValidatorToJsonSchema(config.returns) }
      : {}),
    ...(config.identityArg !== undefined
      ? { identityArg: config.identityArg }
      : {}),
    ...(config.mrtrArgs !== undefined ? { mrtrArgs: config.mrtrArgs } : {}),
    ...(config.beforeCall !== undefined
      ? { beforeCall: config.beforeCall }
      : {}),
    ...(config.taskSupport !== undefined
      ? { taskSupport: config.taskSupport }
      : {}),
    ...(config.title !== undefined ? { title: config.title } : {}),
    ...(config.annotations !== undefined
      ? { annotations: config.annotations }
      : {}),
    ...(config._meta !== undefined ? { _meta: config._meta } : {}),
    ...(config.securitySchemes !== undefined
      ? { securitySchemes: config.securitySchemes }
      : {}),
    ...(config.icons !== undefined ? { icons: config.icons } : {}),
    ...(config.metadata !== undefined ? { metadata: config.metadata } : {}),
  } as McpToolDefinition & { fn: Ref; kind: Kind };
}

/**
 * Declare a Convex `query` function as an MCP tool. The `fn` reference must
 * point to a `query`; passing a mutation or action is a compile error.
 *
 * `args` is checked against `FunctionArgs<typeof fn>` at compile time, so a
 * drift between the registered Convex function and the tool descriptor
 * cannot ship undetected.
 *
 * Authorization is *not* configured per-tool. The host passes a single
 * `authorize` callback to `gateway.handleMcpRequest({ authorize })`; it
 * sees every `tools/call` (and every `tools/list` filter) and decides
 * whether to allow it.
 */
export function defineMcpQuery<
  Ref extends ToolFunctionReference<"query">,
  ArgsV extends PropertyValidators,
  ReturnsV extends GenericValidator | undefined = undefined,
>(
  config: McpToolConfigBase<Ref, ArgsV, ReturnsV> &
    ValidateArgs<Ref, ArgsV> &
    ValidateReturns<Ref, ReturnsV>,
): McpToolDefinition & { fn: Ref; kind: "query" } {
  return build(
    "query",
    config as unknown as McpToolConfigBase<Ref, ArgsV, ReturnsV>,
  );
}

/**
 * Declare a Convex `mutation` function as an MCP tool. Mirrors
 * `defineMcpQuery`; the `fn` reference must point to a mutation
 * (passing a query or action is a compile error) and `args` is
 * checked against `FunctionArgs<typeof fn>` at compile time.
 */
export function defineMcpMutation<
  Ref extends ToolFunctionReference<"mutation">,
  ArgsV extends PropertyValidators,
  ReturnsV extends GenericValidator | undefined = undefined,
>(
  config: McpToolConfigBase<Ref, ArgsV, ReturnsV> &
    ValidateArgs<Ref, ArgsV> &
    ValidateReturns<Ref, ReturnsV>,
): McpToolDefinition & { fn: Ref; kind: "mutation" } {
  return build(
    "mutation",
    config as unknown as McpToolConfigBase<Ref, ArgsV, ReturnsV>,
  );
}

/**
 * Declare a Convex `action` function as an MCP tool. Mirrors
 * `defineMcpQuery`; the `fn` reference must point to an action
 * (passing a query or mutation is a compile error) and `args` is
 * checked against `FunctionArgs<typeof fn>` at compile time. Use
 * this for tools that perform external IO (fetch, third-party APIs)
 * or non-transactional work.
 */
export function defineMcpAction<
  Ref extends ToolFunctionReference<"action">,
  ArgsV extends PropertyValidators,
  ReturnsV extends GenericValidator | undefined = undefined,
>(
  config: McpToolConfigBase<Ref, ArgsV, ReturnsV> &
    ValidateArgs<Ref, ArgsV> &
    ValidateReturns<Ref, ReturnsV>,
): McpToolDefinition & { fn: Ref; kind: "action" } {
  return build(
    "action",
    config as unknown as McpToolConfigBase<Ref, ArgsV, ReturnsV>,
  );
}

/**
 * Declare a concrete MCP resource. The returned provider can be passed to
 * `gateway.handleMcpRequest({ resources: [...] })`.
 *
 * This is intentionally a lightweight primitive: it gives resources the same
 * first-class declaration style as `defineMcpQuery` / `defineMcpMutation` /
 * `defineMcpAction`, while registry sync, audit, authorization hooks, resource
 * templates, and subscriptions remain separate feature layers.
 */
export function defineMcpResource(
  config: McpResourceConfig,
): McpResourceRegistration {
  // Validate the descriptor shape (uri, name, and any title/description/
  // mimeType/size/annotations) with the same rules the request handler
  // enforces on provider output, so a bad declaration fails loud here.
  const problem = describeResourceProblem(config);
  if (problem) {
    throw new Error(`MCP resource is invalid: ${problem}`);
  }
  if (typeof config.read !== "function") {
    throw new Error("MCP resource read must be a function");
  }

  // Full shape served by the provider's `list` (carries the runtime-only
  // title/annotations/size).
  const publicResource: McpResource = {
    uri: config.uri,
    name: config.name,
    ...(config.title !== undefined ? { title: config.title } : {}),
    ...(config.description !== undefined
      ? { description: config.description }
      : {}),
    ...(config.mimeType !== undefined ? { mimeType: config.mimeType } : {}),
    ...(config.annotations !== undefined
      ? { annotations: config.annotations }
      : {}),
    ...(config.icons !== undefined ? { icons: config.icons } : {}),
    ...(config.size !== undefined ? { size: config.size } : {}),
  };
  // Narrow descriptor persisted in the registry: only the fields the
  // component schema accepts. title/annotations/icons/size are runtime-only and
  // must NOT leak here, or declarative sync (replaceResources) would reject
  // them as unknown fields.
  const resource: McpResourceDescriptor = {
    uri: config.uri,
    name: config.name,
    ...(config.description !== undefined
      ? { description: config.description }
      : {}),
    ...(config.mimeType !== undefined ? { mimeType: config.mimeType } : {}),
    ...(config.metadata !== undefined ? { metadata: config.metadata } : {}),
  };

  return {
    name: config.name,
    resource,
    list: async () => [publicResource],
    read: async (ctx, args) => {
      if (args.uri !== config.uri) return null;
      return await config.read(ctx, args);
    },
  };
}

export type McpResourceTemplateConfig = McpResourceTemplate & {
  /**
   * Optional server-side read handler for URIs that match `uriTemplate`.
   * When present, the gateway resolves matching `resources/read` requests by
   * calling this with the extracted `params` (concrete resources still take
   * precedence). When omitted, the template is listing-only: clients expand
   * it and read the concrete URI through another provider.
   */
  read?: McpResourceTemplateReadHandler;
};

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Compile an RFC 6570 *level-1* URI template (simple `{var}` placeholders)
 * into a matcher. Each `{var}` matches exactly one URI path segment (no
 * `/`), the correct behavior for simple string expansion, where reserved
 * characters are percent-encoded and so never appear literally. Operators
 * (`{+var}`, `{#var}`, `{/var}`, `{?var}`, `{&var}`, `{;var}`, `{.var}`)
 * and comma-separated variable lists (`{a,b}`) are intentionally
 * unsupported in this phase: they throw at definition time so an
 * unsupported template fails loudly instead of silently never matching.
 */
function compileUriTemplate(
  uriTemplate: string,
): (uri: string) => Record<string, string> | null {
  const varNames: string[] = [];
  let pattern = "";
  let i = 0;
  while (i < uriTemplate.length) {
    const ch = uriTemplate[i];
    if (ch === "{") {
      const end = uriTemplate.indexOf("}", i);
      if (end === -1) {
        throw new Error(
          `MCP resource template "${uriTemplate}" has an unclosed "{" expression.`,
        );
      }
      const expr = uriTemplate.slice(i + 1, end);
      // The variable name becomes a regex named-capture group, which must be
      // a valid identifier (letter/underscore first, then letters/digits/
      // underscore). Allowing a leading digit here would pass this check but
      // make `new RegExp("(?<2x>...)")` throw an opaque SyntaxError below.
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(expr)) {
        throw new Error(
          `MCP resource template "${uriTemplate}" uses an unsupported ` +
            `expression "{${expr}}". Only simple level-1 placeholders ` +
            `("{name}", where name is a letter/underscore followed by ` +
            `letters, digits, or underscores) are supported; operators ` +
            `(+ # . / ; ? &) and comma lists ("{a,b}") are not.`,
        );
      }
      if (varNames.includes(expr)) {
        throw new Error(
          `MCP resource template "${uriTemplate}" repeats the variable ` +
            `"{${expr}}"; each variable must be unique.`,
        );
      }
      varNames.push(expr);
      pattern += `(?<${expr}>[^/]+)`;
      i = end + 1;
    } else {
      pattern += escapeRegExp(ch);
      i += 1;
    }
  }
  if (varNames.length === 0) {
    throw new Error(
      `MCP resource template "${uriTemplate}" contains no "{var}" ` +
        `placeholder; use defineMcpResource for a concrete resource instead.`,
    );
  }
  const regex = new RegExp(`^${pattern}$`);
  return (uri: string) => {
    const match = regex.exec(uri);
    if (!match || !match.groups) return null;
    return { ...match.groups };
  };
}

/**
 * Declare an MCP resource template (RFC 6570). The returned provider can be
 * passed to `gateway.handleMcpRequest({ resourceTemplates: [...] })`: it is
 * advertised via `resources/templates/list`, and, when a `read` handler is
 * supplied, used to resolve `resources/read` requests whose URI matches
 * `uriTemplate` (concrete resources declared via `defineMcpResource` always
 * take precedence).
 *
 * Use a template when resources are parameterized (e.g.
 * `weather://{city}/current`); use `defineMcpResource` for a fixed, concrete
 * URI. Only simple level-1 `{var}` placeholders are supported; an
 * unsupported template throws here at definition time.
 */
export function defineMcpResourceTemplate(
  config: McpResourceTemplateConfig,
): McpResourceTemplateProvider {
  if (
    typeof config.uriTemplate !== "string" ||
    config.uriTemplate.length === 0
  ) {
    throw new Error(
      "MCP resource template uriTemplate must be a non-empty string",
    );
  }
  if (typeof config.name !== "string" || config.name.length === 0) {
    throw new Error("MCP resource template name must be a non-empty string");
  }
  if (config.read !== undefined && typeof config.read !== "function") {
    throw new Error(
      "MCP resource template read must be a function when provided",
    );
  }
  // Validate any title/description/mimeType/annotations with the same rules
  // the request handler enforces, so a bad declaration fails loud here.
  const problem = describeResourceTemplateProblem(config);
  if (problem) {
    throw new Error(`MCP resource template is invalid: ${problem}`);
  }
  // Compile eagerly so an invalid uriTemplate fails at declaration time.
  const match = compileUriTemplate(config.uriTemplate);
  const template = pickTemplateFields(config);
  return {
    template,
    match,
    ...(config.read !== undefined ? { read: config.read } : {}),
  };
}

export type McpPromptConfig = McpPrompt & {
  /**
   * Build the prompt's messages. Called only for `prompts/get` of this
   * prompt, after `authorizePrompt` allowed it and with `arguments`
   * already checked against the declaration (strings only, no undeclared
   * argument, every required one present).
   */
  get: McpPromptGetHandler;
};

/**
 * Declare an MCP prompt. The returned provider can be passed to
 * `gateway.handleMcpRequest({ prompts: [...] })`, which lists it in
 * `prompts/list` and serves it from `prompts/get`.
 *
 * ```ts
 * const reviewInvoice = defineMcpPrompt({
 *   name: "review_invoice",
 *   description: "Review one invoice before it is sent",
 *   arguments: [{ name: "invoiceId", required: true }],
 *   get: async (ctx, { arguments: { invoiceId } }) => ({
 *     messages: [
 *       {
 *         role: "user",
 *         content: { type: "text", text: `Review invoice ${invoiceId}.` },
 *       },
 *     ],
 *   }),
 * });
 * ```
 *
 * The descriptor is validated here, so a malformed one fails at
 * declaration time rather than on a client's `prompts/list`.
 */
export function defineMcpPrompt(config: McpPromptConfig): McpPromptProvider {
  const problem = describePromptProblem(config);
  if (problem) {
    throw new Error(`MCP prompt is invalid: ${problem}`);
  }
  if (typeof config.get !== "function") {
    throw new Error("MCP prompt get must be a function");
  }
  return { prompt: pickPromptFields(config), get: config.get };
}

function isStaticResourceProvider(
  provider: McpResourceProvider,
): provider is McpResourceRegistration {
  return (
    typeof (provider as { resource?: unknown }).resource === "object" &&
    (provider as { resource?: unknown }).resource !== null
  );
}

function declaredResourcesFromProviders(
  providers: McpResourceProvider[] | undefined,
): McpResourceDescriptor[] {
  return (providers ?? [])
    .filter(isStaticResourceProvider)
    .map((provider) => provider.resource);
}

/**
 * The value stored as a catalog fingerprint on the singleton config row: a
 * fixed 71-character `sha256:<hex>` digest of the normalized catalog, so the
 * row stays small however large the catalog grows. A legacy raw-JSON value
 * on an upgraded row never equals it and re-syncs once (docs/architecture.md).
 */
async function catalogDigest(serialized: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(serialized),
  );
  const hex = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `sha256:${hex}`;
}

async function resourcesFingerprint(
  resources: McpResourceDescriptor[],
): Promise<string> {
  const normalized = resources
    .map((resource) => ({
      uri: resource.uri,
      name: resource.name,
      description: resource.description ?? null,
      mimeType: resource.mimeType ?? null,
      metadata: resource.metadata ?? null,
    }))
    .sort((a, b) => (a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0));
  return await catalogDigest(JSON.stringify(normalized));
}

async function syncDeclaredResources(
  ctx: RunMutationCtx,
  component: ComponentApi,
  resources: McpResourceDescriptor[],
): Promise<void> {
  const fingerprint = await resourcesFingerprint(resources);
  const current = await ctx.runQuery(
    component.registry.getResourcesFingerprint,
    {},
  );
  if (current === fingerprint) return;
  await ctx.runMutation(component.registry.replaceResources, {
    resources,
    fingerprint,
  });
}

/**
 * Project each template provider's `.template` into the registry descriptor
 * shape (known fields only, defends against a hand-built provider whose
 * `.template` carries extra keys the registry's validator would reject).
 * Every template provider carries `.template`, so unlike resources there is
 * no "static vs runtime-only" split to filter on.
 */
function declaredResourceTemplatesFromProviders(
  providers: McpResourceTemplateProvider[] | undefined,
): McpResourceTemplate[] {
  return (providers ?? []).map((provider) =>
    pickTemplateFields(provider.template),
  );
}

async function resourceTemplatesFingerprint(
  templates: McpResourceTemplate[],
): Promise<string> {
  const normalized = templates
    .map((template) => ({
      uriTemplate: template.uriTemplate,
      name: template.name,
      title: template.title ?? null,
      description: template.description ?? null,
      mimeType: template.mimeType ?? null,
      annotations: template.annotations ?? null,
      // Persisted, so a change has to churn the fingerprint or the row
      // would keep serving the old icons.
      icons: template.icons ?? null,
    }))
    .sort((a, b) =>
      a.uriTemplate < b.uriTemplate
        ? -1
        : a.uriTemplate > b.uriTemplate
          ? 1
          : 0,
    );
  return await catalogDigest(JSON.stringify(normalized));
}

async function syncDeclaredResourceTemplates(
  ctx: RunMutationCtx,
  component: ComponentApi,
  templates: McpResourceTemplate[],
): Promise<void> {
  const fingerprint = await resourceTemplatesFingerprint(templates);
  const current = await ctx.runQuery(
    component.registry.getResourceTemplatesFingerprint,
    {},
  );
  if (current === fingerprint) return;
  await ctx.runMutation(component.registry.replaceResourceTemplates, {
    templates,
    fingerprint,
  });
}

/**
 * Collect the client-facing protocol fields into the single column the
 * registry stores. Returns `undefined` when the tool declares none, so
 * the row stays free of an empty object and matches how every other
 * optional field is written.
 */
function toolProtocolMetadata(
  tool: McpToolRegistration,
): Record<string, unknown> | undefined {
  const protocolMetadata = {
    ...(tool.title !== undefined ? { title: tool.title } : {}),
    ...(tool.annotations !== undefined
      ? { annotations: tool.annotations }
      : {}),
    ...(tool._meta !== undefined ? { _meta: tool._meta } : {}),
    ...(tool.securitySchemes !== undefined
      ? { securitySchemes: tool.securitySchemes }
      : {}),
    ...(tool.icons !== undefined ? { icons: tool.icons } : {}),
  };
  return Object.keys(protocolMetadata).length > 0
    ? protocolMetadata
    : undefined;
}

/** `toolProtocolMetadata` as a spreadable registry row fragment. */
function protocolMetadataField(tool: McpToolRegistration) {
  const protocolMetadata = toolProtocolMetadata(tool);
  return protocolMetadata !== undefined ? { protocolMetadata } : {};
}

/**
 * Resolve a declarative tool list into the registry's row shape,
 * creating a `functionHandle` per tool. Shared by `register` and the
 * declarative `tools` sync.
 */
/**
 * Reject a hand-written `inputSchema` whose `x-mcp-header` annotations
 * violate the Streamable HTTP constraints. Catching it here names the
 * offending tool; the alternative is every modern `tools/call` for that
 * tool failing at runtime with nothing pointing at the cause.
 *
 * Only the imperative path can produce this. `defineMcp*` derives the
 * schema from Convex validators, which never emit the annotation.
 *
 * On `registerTool` / `register` this fails the registration mutation. On
 * the declarative `tools` path it fails catalog sync, which runs on every
 * modern request and on legacy `initialize`, so one malformed schema takes
 * the whole endpoint down until the list is fixed. That is deliberate and
 * matches how a duplicate tool name already behaves: a declarative catalog
 * is all-or-nothing, and silently dropping a tool is the drift this API
 * exists to prevent.
 */
function assertToolHeaderSchemas(tools: McpToolRegistration[]): void {
  for (const tool of tools) {
    const problem = describeToolHeaderSchemaProblem(
      resolveToolSchemas(tool).headerSchema,
    );
    if (problem) {
      throw new Error(
        `MCP tool "${tool.name}" has an invalid inputSchema: ${problem}.`,
      );
    }
  }
}

/**
 * Reject a malformed `icons` array where a catalog enters the gateway, so a
 * typo names the tool here instead of shipping a descriptor a validating
 * client would drop. Resources and templates get the same check through
 * `describeResourceProblem` / `describeResourceTemplateProblem`, which run
 * at declaration time inside `defineMcpResource*`.
 */
function assertToolIcons(tools: McpToolRegistration[]): void {
  for (const tool of tools) {
    const problem = describeIconsProblem(tool.icons, "tool");
    if (problem) {
      throw new Error(`MCP tool "${tool.name}" has invalid icons: ${problem}.`);
    }
  }
}

/**
 * Per-tool MRTR invariants, enforced where a catalog enters the gateway
 * rather than only in `defineMcp*`.
 *
 * `defineMcp*` cannot be the only line of defence: a host may hand
 * `handleMcpRequest({ tools })` a hand-built or spread
 * `McpToolRegistration`, and nothing downstream would notice. These run
 * in the same place and for the same reason as
 * `assertToolHeaderSchemas`, ahead of the fingerprint short-circuit.
 */
function assertMrtrToolInvariants(tools: McpToolRegistration[]): void {
  for (const tool of tools) {
    // A replayed continuation dispatches again. Without the chain's
    // idempotency key the tool cannot tell the repeat from a new call,
    // so a confirmed mutation would apply twice. Queries are exempt:
    // nothing durable to double-apply.
    if (
      tool.beforeCall !== undefined &&
      tool.mrtrArgs === undefined &&
      tool.kind !== "query"
    ) {
      throw new Error(
        `MCP tool "${tool.name}" is a ${tool.kind} with beforeCall but no ` +
          `mrtrArgs. A replayed continuation dispatches again, and the ` +
          `chain's idempotency key is how the tool deduplicates it.`,
      );
    }
    // NOT ported from `defineMcp*`: "mrtrArgs requires beforeCall".
    // That rule is right when defining a tool, but at the catalog
    // boundary a row carrying `mrtrArgs` with no hook is the supported
    // imperative way to mark a row gated. It fails closed by design
    // when served by a handler without a matching `beforeCall`, which
    // is the point, so rejecting it here would break that pattern.
  }
}

/**
 * Reject a catalog that reaches one Convex function through both a
 * gated and an ungated tool.
 *
 * A confirmation is worth only as much as the least guarded route to
 * the same function: leaving an ungated alias in the catalog hands the
 * model a name that runs the destructive path with no confirmation, no
 * chain and no idempotency key.
 *
 * Keyed on the resolved `functionHandle` rather than on the reference,
 * which is why it runs here instead of alongside the per-tool rules:
 * `api.*` refs are distinct objects per property access and component
 * refs are freshly minted proxies that `getFunctionName` refuses
 * outright, so nothing about the reference identifies the function.
 * The handle does, for every reference kind.
 *
 * Queries are exempt for the same reason as above: an ungated alias of
 * a read is not a bypass of anything.
 */
function assertNoUngatedAlias(
  resolved: { name: string; kind: string; functionHandle: string; mrtrGated?: boolean }[],
): void {
  const byHandle = new Map<string, { gated: string[]; open: string[] }>();
  for (const tool of resolved) {
    if (tool.kind === "query") continue;
    const entry = byHandle.get(tool.functionHandle) ?? { gated: [], open: [] };
    (tool.mrtrGated ? entry.gated : entry.open).push(tool.name);
    byHandle.set(tool.functionHandle, entry);
  }
  for (const entry of byHandle.values()) {
    if (entry.gated.length > 0 && entry.open.length > 0) {
      throw new Error(
        `One Convex function is registered both with and without an MRTR ` +
          `gate: ${entry.gated.join(", ")} require confirmation, but ` +
          `${entry.open.join(", ")} do not. The ungated name defeats the ` +
          `gate. Remove it, or gate every registration of that function.`,
      );
    }
  }
}

function decodeListedSchema(stored: unknown): unknown {
  try {
    return schemaFromStorage(stored);
  } catch {
    return stored;
  }
}

type ResolvedToolSchemas = {
  /** Resolved internal view: object or JSON string for deep schemas. */
  inputSchema: unknown;
  outputSchema: unknown;
  /**
   * `inputSchema` decoded once, as the runtime `Mcp-Param-*` walk will
   * read it back: what `assertToolHeaderSchemas` validates on every sync.
   */
  headerSchema: unknown;
  /** Authored verbatim, JSON-encoded: what the client is shown. */
  authoredInputSchemaJson: string | undefined;
  authoredOutputSchemaJson: string | undefined;
};

/**
 * Per-tool-object memo of the resolved schemas. A declarative `tools`
 * array is a stable set of objects the host passes on every request, so
 * keying on the tool object dedupes both the two resolutions per
 * registration (`assertToolHeaderSchemas` + `resolveToolHandles`) and
 * the repeat on every catalog sync, where `assertToolHeaderSchemas`
 * runs ahead of the fingerprint short-circuit. `resolveJsonSchemaBounded`
 * is pure over `inputSchema`/`outputSchema`, which never mutate on a
 * registration object, so caching by identity is sound. A `WeakMap`
 * lets one-off tool objects (imperative `registerTool`) be collected.
 * Only successes are cached; an unresolvable schema throws (and takes
 * the endpoint down until fixed), so recomputing that rare failure is
 * fine.
 */
const resolvedSchemaCache = new WeakMap<object, ResolvedToolSchemas>();

/**
 * Resolve a tool's `inputSchema`/`outputSchema` within the bounded
 * `$ref` budgets, failing loudly with the tool named. The RESOLVED
 * input schema is validated for `x-mcp-header` reachability and stored
 * (JSON-encoded when deep): inlining at registration means the runtime
 * `Mcp-Param-*` walk (which does not follow references) sees exactly
 * what was validated here, so an annotation behind a `$ref` can never
 * end up declared-but-silently-unenforced. Schemas without `$ref`s are
 * returned verbatim. Memoized per tool object (see `resolvedSchemaCache`).
 */
/**
 * The authored schema as it is persisted: JSON, under the same byte
 * budget the resolved copy answers to. The two sizes are independent,
 * because a schema whose bulk sits in unreferenced `$defs` resolves
 * small and stays large here. Without a budget of its own, a big enough
 * one pushes the row past Convex's document limit and the write fails
 * from inside Convex, which is the failure this whole split exists to
 * keep at registration.
 */
function authoredSchemaJson(
  tool: McpToolRegistration,
  field: "inputSchema" | "outputSchema",
): string | undefined {
  const json = JSON.stringify(tool[field]);
  if (json === undefined) return undefined;
  const size = utf8ByteLength(json);
  if (size > SCHEMA_MAX_RESOLVED_BYTES) {
    throw new Error(
      `MCP tool "${tool.name}" has an oversized ${field}: authored schema ` +
        `exceeds the size budget (${size} > ${SCHEMA_MAX_RESOLVED_BYTES} ` +
        `UTF-8 bytes).`,
    );
  }
  return json;
}

function resolveToolSchemas(tool: McpToolRegistration): ResolvedToolSchemas {
  const cached = resolvedSchemaCache.get(tool);
  if (cached !== undefined) return cached;

  const input = resolveJsonSchemaBounded(tool.inputSchema);
  if (input.problem !== undefined) {
    throw new Error(
      `MCP tool "${tool.name}" has an unresolvable inputSchema: ${input.problem}.`,
    );
  }
  const storableInput = prepareSchemaForStorage(input.resolved);
  if (storableInput.problem !== undefined) {
    throw new Error(
      `MCP tool "${tool.name}" has an unstorable inputSchema: ${storableInput.problem}.`,
    );
  }
  const headerSchema = schemaFromStorage(storableInput.storable);
  const authoredInputSchemaJson = authoredSchemaJson(tool, "inputSchema");
  let resolved: ResolvedToolSchemas;
  if (tool.outputSchema === undefined) {
    resolved = {
      inputSchema: storableInput.storable,
      outputSchema: undefined,
      headerSchema,
      authoredInputSchemaJson,
      authoredOutputSchemaJson: undefined,
    };
  } else {
    const output = resolveJsonSchemaBounded(tool.outputSchema);
    if (output.problem !== undefined) {
      throw new Error(
        `MCP tool "${tool.name}" has an unresolvable outputSchema: ${output.problem}.`,
      );
    }
    const storableOutput = prepareSchemaForStorage(output.resolved);
    if (storableOutput.problem !== undefined) {
      throw new Error(
        `MCP tool "${tool.name}" has an unstorable outputSchema: ${storableOutput.problem}.`,
      );
    }
    resolved = {
      inputSchema: storableInput.storable,
      outputSchema: storableOutput.storable,
      headerSchema,
      authoredInputSchemaJson,
      authoredOutputSchemaJson: authoredSchemaJson(tool, "outputSchema"),
    };
  }
  resolvedSchemaCache.set(tool, resolved);
  return resolved;
}

/**
 * Reject task support on a tool that asked for its arguments to be
 * kept out of the audit log. A task stores the caller's `args` verbatim in
 * the component's `tasks` table for the whole retention window (execution
 * needs them), so honouring `metadata.auditArgs: false` / `{ redact }` in
 * the audit row while persisting the same values next to it would be a
 * false promise. Fail at registration, where the contradiction is
 * fixable, instead of leaking silently at runtime.
 */
function assertTaskAuditCompatibility(tools: McpToolRegistration[]): void {
  for (const tool of tools) {
    if (mcpTaskSupportLevel(tool) === "forbidden") continue;
    const auditArgs = (
      tool.metadata as { auditArgs?: false | true | { redact?: string[] } } | undefined
    )?.auditArgs;
    if (auditArgs === undefined || auditArgs === true) continue;
    throw new Error(
      `MCP tool "${tool.name}" cannot combine taskSupport with ` +
        "metadata.auditArgs: a task persists its arguments verbatim in the " +
        "component's tasks table, so argument redaction cannot be honoured. " +
        "Drop taskSupport, or stop redacting this tool's arguments.",
    );
  }
}

async function resolveToolHandles(tools: McpToolRegistration[]) {
  assertToolHeaderSchemas(tools);
  assertToolIcons(tools);
  assertTaskAuditCompatibility(tools);
  assertMrtrToolInvariants(tools);
  const handles = await Promise.all(
    tools.map(async (tool) => {
      const schemas = resolveToolSchemas(tool);
      return {
      name: tool.name,
      description: tool.description,
      kind: tool.kind,
      functionHandle: await createFunctionHandle(tool.fn as any),
      inputSchema: schemas.inputSchema,
      ...(schemas.outputSchema !== undefined
        ? { outputSchema: schemas.outputSchema }
        : {}),
      ...(schemas.authoredInputSchemaJson !== undefined
        ? { authoredInputSchemaJson: schemas.authoredInputSchemaJson }
        : {}),
      ...(schemas.authoredOutputSchemaJson !== undefined
        ? { authoredOutputSchemaJson: schemas.authoredOutputSchemaJson }
        : {}),
      ...(tool.identityArg !== undefined
        ? { identityArg: tool.identityArg }
        : {}),
      ...(tool.mrtrArgs !== undefined ? { mrtrArgs: tool.mrtrArgs } : {}),
      // Persist the gate in the registry row itself: a row registered
      // with a hook (or reserving the key) must fail closed when served
      // by a handler that has no matching `beforeCall`, including via a
      // stale declarative catalog or an imperative registration that
      // kept `mrtrArgs`.
      ...(tool.beforeCall !== undefined || tool.mrtrArgs !== undefined
        ? { mrtrGated: true }
        : {}),
      ...(tool.taskSupport !== undefined
        ? { taskSupport: tool.taskSupport }
        : {}),
      ...protocolMetadataField(tool),
      ...(tool.metadata !== undefined ? { metadata: tool.metadata } : {}),
      };
    }),
  );
  // Keyed on the resolved handles, so it runs once they exist.
  assertNoUngatedAlias(handles);
  return handles;
}

function assertNoImperativeBeforeCall(tools: McpToolRegistration[]): void {
  const tool = tools.find((candidate) => candidate.beforeCall !== undefined);
  if (tool) {
    throw new Error(
      `Tool "${tool.name}" uses beforeCall and must be passed through ` +
        "handleMcpRequest({ tools }); imperative registration cannot run host-side hooks.",
    );
  }
}

/**
 * Bumped whenever a catalog-level rule is added or tightened. Folded
 * into the fingerprint so an unchanged catalog re-syncs once after an
 * upgrade and is checked against the current rules. Without it a
 * deployment that already synced a catalog the new rules reject keeps
 * its matching fingerprint, never re-syncs, and keeps serving it.
 */
const CATALOG_RULES_VERSION = 1;

/**
 * Stable fingerprint of a declarative tool catalog, computed WITHOUT
 * creating function handles (which is a runtime syscall). Covers every
 * field the registry stores plus the target function's name, sorted by
 * tool name so reordering the source array doesn't churn it.
 */
async function toolsFingerprint(
  tools: McpToolRegistration[],
): Promise<string> {
  const normalized = tools
    .map((tool) => ({
      name: tool.name,
      description: tool.description,
      kind: tool.kind,
      fn: getFunctionName(tool.fn),
      inputSchema: tool.inputSchema ?? null,
      outputSchema: tool.outputSchema ?? null,
      identityArg: tool.identityArg ?? null,
      mrtrArgs: tool.mrtrArgs ?? null,
      // Adding or removing a hook changes the stored gate flag, so it
      // must churn the fingerprint or the row would never resync.
      mrtrGated: tool.beforeCall !== undefined || tool.mrtrArgs !== undefined,
      taskSupport: tool.taskSupport ?? null,
      protocolMetadata: toolProtocolMetadata(tool) ?? null,
      metadata: tool.metadata ?? null,
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  // The fingerprint is computed over AUTHORED schemas while the registry
  // stores resolved ones, so a change in resolution semantics would
  // otherwise produce an unchanged fingerprint and leave deployments
  // advertising schemas resolved by the old rules indefinitely. Folding
  // the resolver version in makes such a change self-healing: the next
  // request re-syncs the catalog.
  return await catalogDigest(
    JSON.stringify({
      resolver: SCHEMA_RESOLVER_VERSION,
      rules: CATALOG_RULES_VERSION,
      normalized,
    }),
  );
}

/**
 * Reconcile the component registry from a declarative `tools` list, but
 * only when it actually changed. Compares the in-memory fingerprint
 * against the one stored at the last sync; on a match it does nothing
 * (one cheap query, no handle creation, no writes), so calling it on
 * every `initialize` is cheap in the steady state.
 */
async function syncDeclaredTools(
  ctx: RunMutationCtx,
  component: ComponentApi,
  tools: McpToolRegistration[],
): Promise<void> {
  // Ahead of the fingerprint short-circuit: an in-memory schema walk is
  // cheaper than the fingerprint itself, and validating only on change
  // would let a catalog that was synced under an older version keep its
  // matching fingerprint and never get checked at all.
  assertToolHeaderSchemas(tools);
  assertToolIcons(tools);
  assertTaskAuditCompatibility(tools);
  assertMrtrToolInvariants(tools);
  const fingerprint = await toolsFingerprint(tools);
  const current = await ctx.runQuery(
    component.registry.getToolsFingerprint,
    {},
  );
  if (current === fingerprint) return;
  const resolved = await resolveToolHandles(tools);
  await ctx.runMutation(component.registry.replaceTools, {
    tools: resolved,
    fingerprint,
  });
}

/**
 * Host-app handle for the MCP gateway component.
 *
 * Authorization is **not** registered ahead of time as a Convex
 * function reference. Pass an `authorize` callback to
 * `gateway.handleMcpRequest` instead; it runs inside the host's
 * HTTP-action context where `ctx.auth.getUserIdentity()` works.
 *
 * Construct one with the generated `components.mcpGateway` and use it
 * to register typesafe tool descriptors:
 *
 * ```ts
 * import {
 *   McpGateway,
 *   defineMcpQuery,
 *   type McpAuthorizerHandler,
 * } from "convex-mcp-gateway";
 * import { components, api } from "./_generated/api.js";
 * import { internalMutation } from "./_generated/server.js";
 *
 * const gateway = new McpGateway(components.mcpGateway);
 *
 * export const bootstrap = internalMutation({
 *   args: {},
 *   handler: async (ctx) => {
 *     await gateway.register(ctx, [defineMcpQuery({ ... })]);
 *   },
 * });
 *
 * export const authorize: McpAuthorizerHandler = async (ctx, args) => {
 *   const identity = await ctx.auth.getUserIdentity();
 *   if (!identity) return { allowed: false, reason: "Unauthorized" };
 *   return { allowed: true };
 * };
 * ```
 */
/**
 * Run one catalog-sync step, logging an actionable hint before letting
 * the failure propagate. A no-op when the host didn't declare that part
 * of the catalog.
 */
async function runSyncStep(
  step: (() => Promise<void>) | undefined,
  hint: string,
): Promise<void> {
  if (!step) return;
  try {
    await step();
  } catch (err) {
    console.error(`[mcp-gateway] ${hint}`, err);
    throw err;
  }
}

export class McpGateway {
  constructor(public component: ComponentApi) {}

  /**
   * Upsert a single tool by name. Prefer `register(ctx, tools[])` for
   * the declarative "this is the full registry" pattern; reach for
   * `registerTool` only in plugin systems that register tools at
   * runtime from disjoint code paths. Replacing a tool clears its
   * `metadata` so a stale field can't survive a re-registration.
   */
  async registerTool(
    ctx: RunMutationCtx,
    tool: McpToolRegistration,
  ): Promise<void> {
    assertToolHeaderSchemas([tool]);
    assertToolIcons([tool]);
    assertTaskAuditCompatibility([tool]);
    assertNoImperativeBeforeCall([tool]);
    // The cross-registration gate rule needs both rows to compare, so it
    // lives in the component's `registry.registerTool` rather than here.
    const schemas = resolveToolSchemas(tool);
    const handle = await createFunctionHandle(tool.fn as any);
    await ctx.runMutation(this.component.registry.registerTool, {
      name: tool.name,
      description: tool.description,
      kind: tool.kind,
      functionHandle: handle,
      inputSchema: schemas.inputSchema,
      ...(schemas.outputSchema !== undefined
        ? { outputSchema: schemas.outputSchema }
        : {}),
      ...(schemas.authoredInputSchemaJson !== undefined
        ? { authoredInputSchemaJson: schemas.authoredInputSchemaJson }
        : {}),
      ...(schemas.authoredOutputSchemaJson !== undefined
        ? { authoredOutputSchemaJson: schemas.authoredOutputSchemaJson }
        : {}),
      ...(tool.identityArg !== undefined
        ? { identityArg: tool.identityArg }
        : {}),
      ...(tool.mrtrArgs !== undefined
        ? { mrtrArgs: tool.mrtrArgs, mrtrGated: true }
        : {}),
      ...(tool.taskSupport !== undefined
        ? { taskSupport: tool.taskSupport }
        : {}),
      ...protocolMetadataField(tool),
      ...(tool.metadata !== undefined ? { metadata: tool.metadata } : {}),
    });
  }

  /**
   * Atomically replace the entire registry with the given list of
   * tools. Any tool currently in the registry whose name isn't in
   * `tools` is removed; named tools are upserted. Runs in a single
   * Convex mutation, so concurrent `tools/list` / `tools/call`
   * callers never observe a partial swap.
   *
   * Replace-always is the only semantics: an additive `register`
   * leaks stale registrations across deploys (the old tool stays
   * exposed forever unless you remember to call `unregisterTool`),
   * which is exactly the kind of silent drift this API exists to
   * prevent. If you need genuinely incremental upserts (e.g. plugin
   * systems that register tools at runtime from disjoint codepaths),
   * call `registerTool` directly per tool.
   */
  async register(
    ctx: RunMutationCtx,
    tools: McpToolRegistration[],
  ): Promise<void> {
    assertNoImperativeBeforeCall(tools);
    const resolved = await resolveToolHandles(tools);
    // No fingerprint: the imperative path clears any declarative
    // fingerprint so a later `tools`-option sync re-applies.
    await ctx.runMutation(this.component.registry.replaceTools, {
      tools: resolved,
    });
  }

  /**
   * Remove a single tool by name. Returns `true` if a row was deleted,
   * `false` if no tool with that name was registered. Prefer
   * `register(ctx, tools[])` for declarative cleanup; this method is
   * for runtime/plugin scenarios.
   */
  async unregisterTool(ctx: RunMutationCtx, name: string): Promise<boolean> {
    return await ctx.runMutation(this.component.registry.unregisterTool, {
      name,
    });
  }

  /**
   * Upsert a single resource by URI. This stores catalog metadata only;
   * resource contents are still served by the resource provider passed to
   * `handleMcpRequest({ resources })`.
   */
  async registerResource(
    ctx: RunMutationCtx,
    resource: McpResourceDescriptor,
  ): Promise<void> {
    const problem = describeResourceProblem(resource);
    if (problem) {
      throw new Error(`MCP resource is invalid: ${problem}`);
    }
    await ctx.runMutation(this.component.registry.registerResource, resource);
  }

  /**
   * Atomically replace the entire resource registry with the given catalog.
   * Any resource currently in the registry whose URI is not in `resources`
   * is removed; matching URIs are upserted. This mirrors `register` for
   * tools, but persists metadata only, not read handlers or contents.
   */
  async registerResources(
    ctx: RunMutationCtx,
    resources: McpResourceDescriptor[],
  ): Promise<void> {
    for (const resource of resources) {
      const problem = describeResourceProblem(resource);
      if (problem) {
        throw new Error(`MCP resource is invalid: ${problem}`);
      }
    }
    await ctx.runMutation(this.component.registry.replaceResources, {
      resources,
    });
  }

  /**
   * Remove a single resource by URI. Returns `true` if a row was deleted,
   * `false` if no resource with that URI was registered.
   */
  async unregisterResource(ctx: RunMutationCtx, uri: string): Promise<boolean> {
    return await ctx.runMutation(this.component.registry.unregisterResource, {
      uri,
    });
  }

  /**
   * List every tool currently in the registry, rows from the component
   * table. Useful for debugging or building admin UIs. `inputSchema` and
   * `outputSchema` are the resolved internal copies, decoded to objects
   * even where a deep schema is stored as a JSON string; an encoded value
   * that does not decode is returned as stored.
   * For the spec-compliant, authorize-filtered catalog that MCP
   * clients see, use the gateway's `tools/list` JSON-RPC method via
   * `handleMcpRequest` instead.
   */
  async listTools(ctx: RunQueryCtx) {
    const rows = await ctx.runQuery(this.component.registry.listTools, {});
    return rows.map((row): typeof row => ({
      ...row,
      inputSchema: decodeListedSchema(row.inputSchema),
      ...(row.outputSchema !== undefined
        ? { outputSchema: decodeListedSchema(row.outputSchema) }
        : {}),
    }));
  }

  /**
   * List every resource currently in the registry, raw rows from the
   * component table. For the spec-compliant catalog that MCP clients see,
   * use `resources/list` via `handleMcpRequest`.
   */
  async listResources(ctx: RunQueryCtx) {
    return await ctx.runQuery(this.component.registry.listResources, {});
  }

  /**
   * Upsert a single resource template by `uriTemplate`. Stores catalog
   * metadata only; matching reads are still served by a template provider
   * passed to `handleMcpRequest({ resourceTemplates })`.
   */
  async registerResourceTemplate(
    ctx: RunMutationCtx,
    template: McpResourceTemplate,
  ): Promise<void> {
    const problem = describeResourceTemplateProblem(template);
    if (problem) {
      throw new Error(`MCP resource template is invalid: ${problem}`);
    }
    await ctx.runMutation(
      this.component.registry.registerResourceTemplate,
      template,
    );
  }

  /**
   * Atomically replace the entire resource-template registry with the given
   * catalog. Templates whose `uriTemplate` is not in `templates` are removed;
   * matching ones are upserted. Mirrors `registerResources`.
   */
  async registerResourceTemplates(
    ctx: RunMutationCtx,
    templates: McpResourceTemplate[],
  ): Promise<void> {
    for (const template of templates) {
      const problem = describeResourceTemplateProblem(template);
      if (problem) {
        throw new Error(`MCP resource template is invalid: ${problem}`);
      }
    }
    await ctx.runMutation(this.component.registry.replaceResourceTemplates, {
      templates,
    });
  }

  /**
   * Remove a single resource template by `uriTemplate`. Returns `true` if a
   * row was deleted, `false` if none was registered.
   */
  async unregisterResourceTemplate(
    ctx: RunMutationCtx,
    uriTemplate: string,
  ): Promise<boolean> {
    return await ctx.runMutation(
      this.component.registry.unregisterResourceTemplate,
      { uriTemplate },
    );
  }

  /**
   * List every resource template currently in the registry, raw rows from
   * the component table. For the spec-compliant catalog that MCP clients
   * see, use `resources/templates/list` via `handleMcpRequest`.
   */
  async listResourceTemplates(ctx: RunQueryCtx) {
    return await ctx.runQuery(
      this.component.registry.listResourceTemplates,
      {},
    );
  }

  /**
   * Inspect the audit log written by the component on every `tools/call`,
   * task lifecycle transition, and (when enabled) resource operation.
   * Returns newest entries first. Filter by `entryType`
   * (`"tool"` | `"resource"` | `"task"`), `toolName`, `resourceUri`,
   * `taskId`, and/or `outcome`; `limit` defaults to 100 and is capped
   * server-side at 1000. (The server applies one index per call; combining
   * `resourceUri` and `toolName` is not meaningful since a row has only one.)
   */
  async listAuditEntries(
    ctx: RunQueryCtx,
    args: {
      entryType?: "tool" | "resource" | "task";
      toolName?: string;
      resourceUri?: string;
      taskId?: string;
      outcome?: "allowed" | "denied" | "error";
      limit?: number;
    } = {},
  ) {
    return await ctx.runQuery(this.component.audit.listEntries, args);
  }

  /**
   * Drop MCP sessions that have not been touched within `idleMs`.
   * Returns the number of rows deleted in this call (up to a
   * bounded batch size, ~200, to stay inside Convex's per-mutation
   * limits). Hosts on busy deployments loop until the return value
   * is `0`, or schedule a follow-up mutation if a single tick is
   * insufficient. The component does not garbage-collect sessions
   * on its own.
   */
  async pruneSessions(ctx: RunMutationCtx, idleMs: number): Promise<number> {
    return await ctx.runMutation(this.component.sessions.pruneSessions, {
      olderThanMs: idleMs,
    });
  }

  /**
   * Drop audit entries older than `retentionMs`. Returns the number
   * of rows deleted in this call (up to a bounded batch size, ~200,
   * to stay inside Convex's per-mutation limits). Callers loop
   * until the return value is `0` to fully drain. Schedule from
   * `crons.ts` for time-based retention:
   *
   * ```ts
   * crons.daily("audit cleanup", { hourUTC: 3, minuteUTC: 0 },
   *   internal.audit.runPrune, {});
   *
   * export const runPrune = internalMutation({
   *   args: {},
   *   handler: async (ctx) => {
   *     let total = 0;
   *     for (;;) {
   *       const n = await gateway.pruneAuditEntries(ctx, 30 * 24 * 60 * 60 * 1000);
   *       total += n;
   *       if (n === 0) break;
   *     }
   *     return total;
   *   },
   * });
   * ```
   */
  async pruneAuditEntries(
    ctx: RunMutationCtx,
    retentionMs: number,
  ): Promise<number> {
    return await ctx.runMutation(this.component.audit.pruneOlderThan, {
      cutoffMs: Date.now() - retentionMs,
    });
  }

  /**
   * Drop expired MRTR bookkeeping: one-time-redemption rows whose
   * continuation has expired, and resolved-chain claims past their
   * window. Both drain through this one call, so hosts wire a single
   * cron. A chain claim is deliberately written with the TTL ceiling
   * rather than the expiry of the continuation that resolved it: it has
   * to outlive every continuation of that chain, or pruning it would
   * let a still-valid sibling resolve the chain a second time. Draining
   * on a schedule is safe; shortening that window is not.
   *
   * Bounded per call; drains by looping until a call deletes nothing.
   * Wire it into the same cron as `pruneAuditEntries` when the `mrtr`
   * option is enabled.
   */
  async pruneMrtrRedemptions(ctx: RunMutationCtx): Promise<number> {
    let total = 0;
    for (;;) {
      const deleted = await ctx.runMutation(
        this.component.mrtr.pruneMrtrRedemptions,
        {},
      );
      total += deleted;
      if (deleted === 0) break;
    }
    return total;
  }

  /**
   * Wipe the entire tool registry. Does **not** touch `config`,
   * `audit`, or `sessions`, only the `tools` table. Intended for
   * tests and one-shot deploy resets where you want the next
   * `register(ctx, [...])` to start from an empty registry.
   */
  async clearTools(ctx: RunMutationCtx): Promise<void> {
    await ctx.runMutation(this.component.registry.clearAllTools, {});
  }

  /**
   * Wipe the entire resource registry. Does not touch tools, config,
   * audit, or sessions.
   */
  async clearResources(ctx: RunMutationCtx): Promise<void> {
    await ctx.runMutation(this.component.registry.clearAllResources, {});
  }

  /**
   * Wipe the entire resource-template registry. Does not touch resources,
   * tools, config, audit, or sessions.
   */
  async clearResourceTemplates(ctx: RunMutationCtx): Promise<void> {
    await ctx.runMutation(
      this.component.registry.clearAllResourceTemplates,
      {},
    );
  }

  /**
   * List the session IDs currently subscribed to `uri` via
   * `resources/subscribe`. A host that fronts the gateway with a
   * push-capable transport reads this to decide whom to deliver a
   * `notifications/resources/updated` to. See the `resourceSubscriptions`
   * option on `handleMcpRequest`. Returned rows may reference sessions that
   * have since been pruned; treat unknown sessions as no-ops and run
   * `pruneResourceSubscriptions` to clean them.
   */
  async listResourceSubscribers(
    ctx: RunQueryCtx,
    uri: string,
  ): Promise<string[]> {
    return await ctx.runQuery(this.component.sessions.listResourceSubscribers, {
      uri,
    });
  }

  /**
   * Delete subscription rows whose session no longer exists (sessions
   * dropped by `pruneSessions` do not cascade their subscriptions). Drains
   * fully by paging through the table in bounded windows (each window is its
   * own component transaction) and returns the total number deleted. Wire it
   * alongside `pruneSessions` in a cron when you use resource subscriptions.
   */
  async pruneResourceSubscriptions(ctx: RunMutationCtx): Promise<number> {
    let total = 0;
    let cursorCreationTime: number | undefined;
    for (;;) {
      const { deleted, cursor } = await ctx.runMutation(
        this.component.sessions.pruneOrphanResourceSubscriptions,
        cursorCreationTime !== undefined ? { cursorCreationTime } : {},
      );
      total += deleted;
      if (cursor === null) break;
      cursorCreationTime = cursor;
    }
    return total;
  }

  /**
   * Trusted full read of one task row, for host executor / workflow code.
   * Unlike the wire-facing `tasks/get` it returns execution data (`args`,
   * `caller`, `idempotencyKey`) and is NOT owner-bound; never expose its
   * result to an MCP client without checking ownership.
   *
   * It also returns EXPIRED rows as-is, where every owner-facing function
   * and every trusted finalizer already treats the task as gone. Check
   * `expiresAt` before acting on a row, or a workflow that sees
   * `status: "working"` will have its `completeTask` answered
   * `"not_found"`.
   */
  async getTask(ctx: RunQueryCtx, taskId: string) {
    return await ctx.runQuery(this.component.tasks.getTaskInternal, {
      taskId,
    });
  }

  /**
   * Mark a task completed with `result`. Called by the host's durable
   * execution (typically the last step of a `@convex-dev/workflow` run)
   * when the `tasks` option was configured with a custom `execute`.
   *
   * Returns `"finalized"`; `"not_found"` (no such task, or it expired
   * while you were working); `"conflict"` (already terminal, e.g. the
   * owner cancelled first, the cancel wins); or `"result_too_large"`,
   * which means the task WAS finalized but as `failed`, because the
   * result could not be stored. The last two both mean the client sees
   * something other than the work you just committed, so check the
   * outcome rather than discarding it.
   */
  async completeTask(
    ctx: RunMutationCtx,
    taskId: string,
    /**
     * Your tool's own return value. Do NOT hand-build a `CallToolResult`:
     * the gateway derives `content` / `structuredContent` / `isError` from
     * this value when a client polls, so the row keeps the value exactly
     * once and both executors converge on one wire shape. Whether the
     * envelope carries `structuredContent` is read from the tool's own
     * registration, not passed here: only you know whether your run
     * failed, and only the registry knows whether the tool advertises an
     * `outputSchema`.
     */
    result: unknown,
    flags?: {
      /**
       * The call ran and reported a failure (a declined confirmation, a
       * validation error). Surfaces as `isError: true` on a COMPLETED
       * task, which is how the synchronous path reports the same thing;
       * `failTask` is for the call never producing a result at all.
       */
      isError?: boolean;
    },
  ) {
    return await ctx.runMutation(this.component.tasks.completeTask, {
      taskId,
      result,
      ...(flags?.isError === true ? { isError: true } : {}),
    });
  }

  /**
   * Mark a task failed. `error.message` reaches the polling client
   * verbatim, so sanitize it like a tool result; pass the full exception
   * text as `auditErrorMessage` when it should land in the audit log
   * instead of on the wire.
   */
  async failTask(
    ctx: RunMutationCtx,
    taskId: string,
    error: { code: number; message: string },
    auditErrorMessage?: string,
  ) {
    return await ctx.runMutation(this.component.tasks.failTask, {
      taskId,
      error,
      ...(auditErrorMessage !== undefined ? { auditErrorMessage } : {}),
    });
  }

  /**
   * Transition a `working` task to `input_required` with MRTR-shaped
   * `inputRequests`. The owner answers via `tasks/update`; the gateway
   * then surfaces the accepted responses through the `onInputResponses`
   * handler option so the host can resume its workflow.
   *
   * Anything other than `"updated"` means the task did NOT enter
   * `input_required`, so nothing will ask the owner and nothing will
   * resume: `"conflict"` (not `working` any more), `"invalid_requests"`
   * (the value is not a plain object, a host-side bug, deliberately
   * distinct from `"conflict"`), `"too_large"`, `"unsupported_executor"`,
   * or `"not_found"`. Throwing from `execute` on a non-`"updated"` answer
   * is the intended handling. Only valid for
   * host-executed tasks (`tasks.execute` configured): the built-in
   * executor runs once and could never resume, so component-executed
   * tasks answer `"unsupported_executor"`.
   */
  async requireTaskInput(
    ctx: RunMutationCtx,
    taskId: string,
    inputRequests: Record<string, unknown>,
  ) {
    return await ctx.runMutation(this.component.tasks.requireTaskInput, {
      taskId,
      inputRequests,
    });
  }

  /**
   * Drop expired task rows. Bounded per call; drains by looping until a
   * call deletes nothing. Wire it into the same cron as
   * `pruneAuditEntries` when tasks are enabled.
   */
  async pruneTasks(ctx: RunMutationCtx): Promise<number> {
    let total = 0;
    for (;;) {
      const deleted = await ctx.runMutation(
        this.component.tasks.pruneTasks,
        {},
      );
      total += deleted;
      if (deleted === 0) break;
    }
    return total;
  }

  /**
   * Cancel every live (non-terminal) task owned by `ownerSubject`, for
   * the revocation case: a deferred task executes with the identity
   * snapshot taken at creation, which stays valid until its TTL even if
   * the caller's access was revoked minutes later. Call this when a
   * subject is revoked to stop its pending tasks before they run.
   * Drains in bounded batches and returns the total cancelled plus the
   * ids. The host must still cancel any durable execution (workflow run)
   * for those ids itself, e.g. from its `onCancel` bookkeeping.
   *
   * Sweeps every mount by default, which is what a revocation means: the
   * subject's access is gone, not one mount's. Pass `scope` to narrow it
   * to the tasks a single mount created (see `tasks.scope` on
   * `handleMcpRequest`).
   */
  async cancelPendingTasksForOwner(
    ctx: RunMutationCtx,
    ownerSubject: string,
    scope?: string,
  ): Promise<{ cancelled: number; taskIds: string[] }> {
    let cancelled = 0;
    let outOfScope = 0;
    const taskIds: string[] = [];
    let cursorCreationTime: number | undefined;
    for (;;) {
      const batch = await ctx.runMutation(
        this.component.tasks.cancelPendingTasksForOwner,
        {
          ownerSubject,
          ...(scope !== undefined ? { scope } : {}),
          ...(cursorCreationTime !== undefined ? { cursorCreationTime } : {}),
        },
      );
      cancelled += batch.cancelled;
      taskIds.push(...batch.taskIds);
      outOfScope += batch.outOfScope;
      if (batch.cursor === null) break;
      cursorCreationTime = batch.cursor;
    }
    // Gated on `outOfScope`, not on `scanned`: a correctly-scoped sweep
    // over a subject whose tasks have all settled legitimately cancels
    // nothing, and warning about that would train operators to ignore it.
    if (outOfScope > 0 && cancelled === 0) {
      // A revocation that cancelled nothing while the subject demonstrably
      // has rows is almost always a wrong `scope`, and reading it as
      // "nothing was pending" leaves the revoked subject's tasks armed
      // until their TTL. The component logs the per-page detail.
      console.warn(
        "[mcp-gateway] revocation sweep cancelled nothing for a scoped " +
          "subject that has task rows; check the scope argument",
        scope,
      );
    }
    return { cancelled, taskIds };
  }

  /**
   * Build a `notifications/resources/list_changed` JSON-RPC notification for
   * the host to deliver over its own transport when the resource catalog
   * changes. The gateway does not deliver it (its HTTP transport cannot
   * push); see the `resourceSubscriptions` option on `handleMcpRequest`.
   */
  buildResourceListChangedNotification(): {
    jsonrpc: "2.0";
    method: "notifications/resources/list_changed";
  } {
    return { jsonrpc: "2.0", method: "notifications/resources/list_changed" };
  }

  /**
   * Build a `notifications/resources/updated` notification for `uri`, for the
   * host to deliver to that resource's subscribers (see
   * `listResourceSubscribers`). The payload carries only the URI; clients
   * re-read via `resources/read`, which re-applies authorization.
   */
  buildResourceUpdatedNotification(uri: string): {
    jsonrpc: "2.0";
    method: "notifications/resources/updated";
    params: { uri: string };
  } {
    return {
      jsonrpc: "2.0",
      method: "notifications/resources/updated",
      params: { uri },
    };
  }

  /**
   * Configure OAuth 2.1 protected-resource discovery so MCP clients can
   * find the authorization server that issues their Bearer tokens.
   *
   * Once set, `tools/call` responses with `-32001 Unauthorized` switch
   * to HTTP 401 with a `WWW-Authenticate: Bearer resource_metadata=...`
   * header. The host must additionally mount the discovery handler at
   * the canonical RFC 9728 path on its own `httpRouter`; see
   * `serveProtectedResourceMetadata`.
   *
   * `resourceUrl` is optional; when omitted the discovery handler
   * derives the resource from the inbound request URL, which is correct
   * for single-tenant deployments. Pass `authServerUrl: null` to disable
   * discovery again. Both URLs are validated as absolute http/https URLs
   * at write time; an invalid value throws `ConvexError` immediately.
   */
  async setOAuthConfig(
    ctx: RunMutationCtx,
    config: { authServerUrl: string | null; resourceUrl?: string | null },
  ): Promise<void> {
    await ctx.runMutation(this.component.registry.setOAuthConfig, {
      authServerUrl: config.authServerUrl,
      ...(config.resourceUrl !== undefined
        ? { resourceUrl: config.resourceUrl }
        : {}),
    });
  }

  /**
   * Handle an MCP HTTP request (POST/GET/DELETE on `/mcp/`). Hosts mount
   * this on their own `httpRouter`; the component's HTTP routes have no
   * `ctx.auth` per Convex's component-isolation model, so the protocol
   * surface lives here on the client side instead.
   *
   * The host supplies an `authorize` callback that runs in the host's
   * action context (so `ctx.auth.getUserIdentity()` works). The
   * callback decides per `tools/call` and per tool in `tools/list`.
   *
   * Pass `tools` to declare the catalog inline (recommended): the
   * gateway reconciles the registry on `initialize`, so you change the
   * list in code and it just applies on the next connect, no separate
   * registration mutation to run. The reconcile is change-detected: it
   * fingerprints the list and only rewrites the registry when something
   * actually changed, so the steady-state cost per connection is a
   * single cheap lookup. The imperative `gateway.register(...)` mutation
   * stays available for dynamic/plugin catalogs.
   *
   * ```ts
   * import { httpRouter } from "convex/server";
   * import { httpAction } from "./_generated/server.js";
   * import { gateway, tools } from "./mcp.js";
   * import { authorize } from "./authorize.js";
   *
   * const http = httpRouter();
   * const mcp = httpAction(async (ctx, req) =>
   *   gateway.handleMcpRequest(ctx, req, { authorize, tools }),
   * );
   * http.route({ path: "/mcp/", method: "POST",   handler: mcp });
   * http.route({ path: "/mcp/", method: "GET",    handler: mcp });
   * http.route({ path: "/mcp/", method: "DELETE", handler: mcp });
   * export default http;
   * ```
   */
  async handleMcpRequest(
    ctx: RunMutationCtx & {
      runAction: (ref: any, args: any) => Promise<any>;
      auth: { getUserIdentity: () => Promise<any> };
    },
    request: Request,
    options: HandleMcpRequestOptions,
  ): Promise<Response> {
    const { tools, resources, resourceTemplates, ...rest } = options;
    const syncTools = tools
      ? async () => {
          await syncDeclaredTools(ctx, this.component, tools);
        }
      : undefined;
    const declaredResources = declaredResourcesFromProviders(resources);
    const syncResources =
      resources !== undefined
        ? async () => {
            await syncDeclaredResources(ctx, this.component, declaredResources);
          }
        : undefined;
    const declaredTemplates =
      declaredResourceTemplatesFromProviders(resourceTemplates);
    const syncResourceTemplates =
      resourceTemplates !== undefined
        ? async () => {
            await syncDeclaredResourceTemplates(
              ctx,
              this.component,
              declaredTemplates,
            );
          }
        : undefined;
    // Each step logs its own hint before rethrowing. The handler only
    // sees "catalog sync failed", so without this the deployment log
    // says nothing about which list is malformed or why.
    const ensureCatalogSynced = async () => {
      await runSyncStep(
        syncTools,
        "declarative tool sync failed; the request will fail. Check the " +
          "`tools` list passed to handleMcpRequest (e.g. duplicate tool names).",
      );
      await runSyncStep(
        syncResources,
        "declarative resource sync failed; the request will fail. Check the " +
          "static resources passed to handleMcpRequest (e.g. duplicate " +
          "resource URIs).",
      );
      await runSyncStep(
        syncResourceTemplates,
        "declarative resource-template sync failed; the request will fail. " +
          "Check the resourceTemplates passed to handleMcpRequest (e.g. " +
          "duplicate uriTemplates).",
      );
    };
    return await handleMcpRequestImpl(ctx, request, this.component, {
      ...rest,
      resources,
      resourceTemplates,
      ensureCatalogSynced,
      declarativeTools: tools,
    });
  }

  /**
   * Serve the RFC 9728 protected-resource metadata document. Hosts mount
   * this on their own `httpRouter` at the canonical well-known path:
   *
   * ```ts
   * import { httpRouter } from "convex/server";
   * import { httpAction } from "./_generated/server.js";
   * import { gateway } from "./mcp.js";  // or wherever you build it
   *
   * const http = httpRouter();
   * http.route({
   *   pathPrefix: "/.well-known/oauth-protected-resource",
   *   method: "GET",
   *   handler: httpAction(async (ctx, request) =>
   *     gateway.serveProtectedResourceMetadata(ctx, request),
   *   ),
   * });
   * export default http;
   * ```
   *
   * The host mounts this route alongside the `/mcp/` route from
   * `handleMcpRequest`; RFC 9728 §3.1 mandates the metadata at
   * `<origin>/.well-known/oauth-protected-resource<path>`. The
   * component itself does not own any HTTP routes (Convex does not
   * propagate `ctx.auth` into component code, so all routes live in
   * the host).
   *
   * Returns `404` when no OAuth config has been set via `setOAuthConfig`.
   */
  async serveProtectedResourceMetadata(
    ctx: RunQueryCtx,
    request: Request,
  ): Promise<Response> {
    // Discovery is read-only public metadata (RFC 9728 §3) and is
    // fetched cross-origin by every browser MCP client. Always
    // permissive CORS, no secrets here.
    const corsHeaders = {
      "access-control-allow-origin": "*",
      vary: "Origin",
    } as const;
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          ...corsHeaders,
          "access-control-allow-methods": "GET, OPTIONS",
          "access-control-allow-headers":
            request.headers.get("access-control-request-headers") ?? "*",
          "access-control-max-age": "86400",
        },
      });
    }
    const oauthConfig = await ctx.runQuery(
      this.component.registry.getOAuthConfig,
      {},
    );
    if (!oauthConfig) {
      return new Response("OAuth discovery not configured", {
        status: 404,
        headers: corsHeaders,
      });
    }
    const url = new URL(request.url);
    const resourcePath = resourcePathFromWellKnownRequest(url.pathname);
    const resource = buildResourceUrl(
      url.origin,
      resourcePath,
      oauthConfig.resourceUrl,
    );
    return new Response(
      JSON.stringify({
        resource,
        authorization_servers: [oauthConfig.authServerUrl],
        bearer_methods_supported: ["header"],
      }),
      {
        status: 200,
        headers: {
          "content-type": "application/json",
          "cache-control": "public, max-age=3600",
          ...corsHeaders,
        },
      },
    );
  }

  // ---------------------------------------------------------------
  // OPTIONAL: OIDC-bridge mode
  //
  // The two methods below are opt-in helpers for hosts whose upstream
  // IdP doesn't support Dynamic Client Registration (RFC 7591), e.g.
  // Pocket-ID 2.x, but who still want browser-based MCP clients
  // (which DO require DCR) to connect.
  //
  // Pattern: the host advertises ITSELF as the authorization server in
  // the protected-resource metadata, mounts these two helpers as
  // `/.well-known/oauth-authorization-server` and `/oauth/register`,
  // pre-registers ONE client with the upstream IdP, and configures
  // these helpers with that client's id. DCR requests from MCP clients
  // are answered with the same fixed client id; everything else (the
  // actual `authorize`, `token`, `userinfo` endpoints) flows directly
  // to the upstream.
  //
  // Hosts that don't need this can ignore both methods. The "dumb"
  // pass-through mode (the host owns auth entirely via its `authorize`
  // callback, with or without `setOAuthConfig` for plain RFC 9728
  // discovery) keeps working unchanged.
  // ---------------------------------------------------------------

  /**
   * Serve RFC 8414 OAuth Authorization Server Metadata, wrapping an
   * upstream IdP. Fetches the upstream's openid-configuration once
   * per process (in-memory cached), copies the relevant fields, and
   * substitutes our own `registration_endpoint` so MCP clients DCR
   * against `handleClientRegistration` instead of the upstream.
   *
   * Mount on the host:
   *
   * ```ts
   * http.route({
   *   path: "/.well-known/oauth-authorization-server",
   *   method: "GET",
   *   handler: httpAction(async (ctx, request) =>
   *     gateway.serveAuthorizationServerMetadata(ctx, request, {
   *       upstreamIssuer: "https://id.example.com",
   *     }),
   *   ),
   * });
   * ```
   */
  async serveAuthorizationServerMetadata(
    _ctx: unknown,
    request: Request,
    options: {
      upstreamIssuer: string;
      /** Path to your `handleClientRegistration` route. Default: `/oauth/register` */
      registrationPath?: string;
      /**
       * Advertise Client ID Metadata Documents (CIMD) when the upstream
       * authorization server declares support. This is intentionally opt-in:
       * the bridge does not fetch or validate a client's metadata document,
       * so it can only expose CIMD when the upstream authorization endpoint
       * performs that validation itself. DCR remains advertised as a
       * backwards-compatible fallback.
       */
      clientIdMetadataDocuments?: boolean;
      /**
       * Fields to override in the bridged metadata. Useful for:
       *
       * - Removing `openid` from `scopes_supported` (when the client
       *   would otherwise request an `id_token` and reject it because
       *   the upstream's `iss` claim won't match the bridge's
       *   advertised `issuer`).
       * - Restricting `response_types_supported` to `["code"]` to
       *   force pure-OAuth code flow (no `id_token` hybrid).
       * - Setting `issuer` to the upstream issuer instead of the
       *   bridge origin, if the client refuses to accept the
       *   mismatch. This legacy workaround violates RFC 8414 issuer
       *   discovery consistency and is rejected by Codex 0.153.4. Prefer
       *   direct upstream discovery with a pre-registered client instead.
       *   See docs/client-interoperability.md.
       *
       * Any key set here replaces the bridged value verbatim. Keys
       * not set fall through to the upstream's value (or our default).
       */
      overrides?: Record<string, unknown>;
    },
  ): Promise<Response> {
    const corsHeaders = {
      "access-control-allow-origin": "*",
      vary: "Origin",
    } as const;
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          ...corsHeaders,
          "access-control-allow-methods": "GET, OPTIONS",
          "access-control-allow-headers":
            request.headers.get("access-control-request-headers") ?? "*",
          "access-control-max-age": "86400",
        },
      });
    }
    const url = new URL(request.url);
    const registrationPath = options.registrationPath ?? "/oauth/register";
    let upstream: Record<string, unknown>;
    try {
      upstream = await fetchOidcConfigCached(options.upstreamIssuer);
    } catch (err) {
      return new Response(
        JSON.stringify({
          error: "upstream_metadata_unreachable",
          error_description: err instanceof Error ? err.message : String(err),
        }),
        {
          status: 502,
          headers: { "content-type": "application/json", ...corsHeaders },
        },
      );
    }
    const body: Record<string, unknown> = {
      issuer: url.origin,
      authorization_endpoint: upstream.authorization_endpoint,
      token_endpoint: upstream.token_endpoint,
      userinfo_endpoint: upstream.userinfo_endpoint,
      jwks_uri: upstream.jwks_uri,
      scopes_supported: upstream.scopes_supported,
      response_types_supported: upstream.response_types_supported,
      grant_types_supported: upstream.grant_types_supported,
      code_challenge_methods_supported:
        upstream.code_challenge_methods_supported,
      // Public-client (PKCE) only at the bridge, secrets stay
      // upstream and never round-trip through here.
      token_endpoint_auth_methods_supported: ["none"],
      registration_endpoint: `${url.origin}${registrationPath}`,
      ...(options.clientIdMetadataDocuments &&
      upstream.client_id_metadata_document_supported === true
        ? { client_id_metadata_document_supported: true }
        : {}),
      ...(options.overrides ?? {}),
    };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: {
        "content-type": "application/json",
        "cache-control": "public, max-age=3600",
        ...corsHeaders,
      },
    });
  }

  /**
   * Serve RFC 7591 Dynamic Client Registration, returning a fixed
   * pre-registered upstream client id for every request. This is the
   * "fake DCR" that lets browser MCP clients (which insist on DCR)
   * connect to upstream IdPs that don't support DCR.
   *
   * **`allowedRedirectPatterns` is required** to prevent open-redirect
   * attacks: without it any caller could "register" a client with an
   * attacker-controlled `redirect_uri` and steal auth codes.
   *
   * Mount on the host:
   *
   * ```ts
   * http.route({
   *   path: "/oauth/register",
   *   method: "POST",
   *   handler: httpAction(async (ctx, request) =>
   *     gateway.handleClientRegistration(ctx, request, {
   *       upstreamClientId: "<your pre-registered id>",
   *       allowedRedirectPatterns: [
   *         /^https:\/\/claude\.ai\//,
   *         /^https:\/\/claude\.com\//,
   *         /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//,
   *       ],
   *     }),
   *   ),
   * });
   * ```
   */
  async handleClientRegistration(
    _ctx: unknown,
    request: Request,
    options: {
      upstreamClientId: string;
      allowedRedirectPatterns: RegExp[];
    },
  ): Promise<Response> {
    const corsHeaders = {
      "access-control-allow-origin": "*",
      vary: "Origin",
    } as const;
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          ...corsHeaders,
          "access-control-allow-methods": "POST, OPTIONS",
          "access-control-allow-headers":
            request.headers.get("access-control-request-headers") ??
            "content-type",
          "access-control-max-age": "86400",
        },
      });
    }
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { allow: "POST, OPTIONS", ...corsHeaders },
      });
    }
    let body: { redirect_uris?: unknown; client_name?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return jsonError(
        400,
        "invalid_client_metadata",
        "Invalid JSON body",
        corsHeaders,
      );
    }
    const redirectUris = Array.isArray(body.redirect_uris)
      ? (body.redirect_uris as unknown[])
      : [];
    if (redirectUris.length === 0) {
      return jsonError(
        400,
        "invalid_redirect_uri",
        "redirect_uris is required and must be a non-empty array",
        corsHeaders,
      );
    }
    const invalid = redirectUris.filter((u) => {
      if (typeof u !== "string") return true;
      return !options.allowedRedirectPatterns.some((p) => p.test(u));
    });
    if (invalid.length > 0) {
      // Truncate each echoed URI to bound response size against an
      // attacker probing the (public, unauthenticated) DCR endpoint
      // with megabyte-scale payloads.
      const sample = invalid.slice(0, 5).map((u) => {
        const s = typeof u === "string" ? u : JSON.stringify(u);
        return s.length > 200 ? `${s.slice(0, 200)}...` : s;
      });
      const description =
        invalid.length === 1
          ? `redirect_uri not allowed: ${sample[0]}`
          : `${invalid.length} redirect_uris not allowed (first ${sample.length}: ${sample.join(", ")})`;
      return jsonError(400, "invalid_redirect_uri", description, corsHeaders);
    }
    return new Response(
      JSON.stringify({
        client_id: options.upstreamClientId,
        client_name: body.client_name ?? "MCP Client",
        redirect_uris: redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
      {
        status: 201,
        headers: {
          "content-type": "application/json",
          "cache-control": "no-store",
          ...corsHeaders,
        },
      },
    );
  }
}

// In-memory cache for upstream OIDC discovery docs. One Convex
// httpAction process serves many requests; refetching openid-config
// per call would add 100ms+ per AS-metadata request for no benefit
// (the doc is effectively static, TTL is 1 hour to recover from
// upstream config changes without a redeploy).
const oidcCache = new Map<
  string,
  { fetchedAt: number; doc: Record<string, unknown> }
>();
const OIDC_CACHE_TTL_MS = 60 * 60 * 1000;

async function fetchOidcConfigCached(
  issuer: string,
): Promise<Record<string, unknown>> {
  // Defense-in-depth against hosts that wire `upstreamIssuer` from
  // request input: reject anything that isn't an absolute http(s) URL,
  // and reject plain http unless it points at localhost (dev).
  // Without this, an attacker controlling the issuer string can turn
  // the gateway into an SSRF primitive against internal services
  // reachable from Convex's egress (e.g. cloud-metadata endpoints).
  let parsed: URL;
  try {
    parsed = new URL(issuer);
  } catch {
    throw new Error(`upstreamIssuer is not a valid URL: ${issuer}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(
      `upstreamIssuer must use http or https, got: ${parsed.protocol}`,
    );
  }
  if (
    parsed.protocol === "http:" &&
    !["localhost", "127.0.0.1", "[::1]", "::1"].includes(parsed.hostname)
  ) {
    throw new Error(
      `upstreamIssuer must use https for non-localhost hosts, got: ${issuer}`,
    );
  }

  const normalizedIssuer = normalizeIssuer(parsed);
  const cached = oidcCache.get(normalizedIssuer);
  if (cached && Date.now() - cached.fetchedAt < OIDC_CACHE_TTL_MS) {
    return cached.doc;
  }
  const url = `${normalizedIssuer}/.well-known/openid-configuration`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(
      `Upstream OIDC discovery returned ${res.status} from ${url}`,
    );
  }
  const doc = (await res.json()) as Record<string, unknown>;
  if (typeof doc.issuer !== "string") {
    throw new Error(`Upstream OIDC discovery is missing issuer at ${url}`);
  }
  let metadataIssuer: string;
  try {
    metadataIssuer = normalizeIssuer(new URL(doc.issuer));
  } catch {
    throw new Error(`Upstream OIDC discovery has an invalid issuer at ${url}`);
  }
  if (metadataIssuer !== normalizedIssuer) {
    throw new Error(
      `Upstream OIDC discovery issuer mismatch: expected ${normalizedIssuer}, got ${metadataIssuer}`,
    );
  }
  // Soft cap on cache size: a host that ever calls this with many
  // distinct issuers (multi-tenant bridge) shouldn't be able to grow
  // the Map unboundedly. 32 entries comfortably covers every
  // realistic deployment.
  if (oidcCache.size >= 32 && !oidcCache.has(normalizedIssuer)) {
    const firstKey = oidcCache.keys().next().value;
    if (firstKey !== undefined) oidcCache.delete(firstKey);
  }
  oidcCache.set(normalizedIssuer, { fetchedAt: Date.now(), doc });
  return doc;
}

function normalizeIssuer(url: URL): string {
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`issuer must use http or https, got: ${url.protocol}`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("issuer must not contain credentials, query, or fragment");
  }
  url.pathname = url.pathname.replace(/\/$/, "");
  return url.toString().replace(/\/$/, "");
}

function jsonError(
  status: number,
  error: string,
  description: string,
  extraHeaders: Record<string, string>,
): Response {
  return new Response(
    JSON.stringify({ error, error_description: description }),
    {
      status,
      headers: { "content-type": "application/json", ...extraHeaders },
    },
  );
}

export default McpGateway;
