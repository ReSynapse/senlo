import type { AuthContext, BetterAuthPlugin } from "better-auth";

type FindOne = AuthContext["adapter"]["findOne"];
type Create = AuthContext["adapter"]["create"];

// Resource rows this isolate has read, per raw D1 binding. `createAuth` runs per
// request, and the OAuth provider's init looks its resource row up every time.
const seenResources = new WeakMap<object, Set<string>>();

/**
 * Skips the OAuth provider's init-time resource lookup once this isolate has seen
 * the row. Seeding is insert-only, so an existing row means init does nothing.
 * Resource reads during OAuth flows use the real context and seed lazily if the
 * row is ever missing (for example after a restore).
 *
 * Two concurrent first requests on a fresh database both try to insert the row.
 * The provider treats a duplicate as success, but Drizzle wraps the constraint
 * error so it is not recognised; a create whose row now exists returns that row.
 */
export function rememberResourceSeed<P extends BetterAuthPlugin>(
  plugin: P,
  database: object | undefined,
): P {
  const init = plugin.init;
  if (!init || !database) return plugin;
  return {
    ...plugin,
    init(context: AuthContext) {
      let seen = seenResources.get(database);
      if (!seen) seenResources.set(database, (seen = new Set()));
      const known = seen;
      const findOne = (async (query: Parameters<FindOne>[0]) => {
        const where = query.where?.length === 1 ? query.where[0] : undefined;
        const identifier =
          query.model === "oauthResource" &&
          where?.field === "identifier" &&
          typeof where.value === "string"
            ? where.value
            : undefined;
        if (identifier && known.has(identifier)) return { identifier };
        const row = await context.adapter.findOne(query);
        if (row && identifier) known.add(identifier);
        return row;
      }) as FindOne;
      const create = (async (query: Parameters<Create>[0]) => {
        try {
          return await context.adapter.create(query);
        } catch (error) {
          const identifier = (query.data as { identifier?: unknown } | undefined)?.identifier;
          if (query.model !== "oauthResource" || typeof identifier !== "string") throw error;
          const raced = await context.adapter.findOne({
            model: "oauthResource",
            where: [{ field: "identifier", value: identifier }],
          });
          if (!raced) throw error;
          known.add(identifier);
          return raced;
        }
      }) as Create;
      const adapter = new Proxy(context.adapter, {
        get: (target, property) =>
          property === "findOne"
            ? findOne
            : property === "create"
              ? create
              : Reflect.get(target, property, target),
      });
      return init(
        new Proxy(context, {
          get: (target, property) =>
            property === "adapter" ? adapter : Reflect.get(target, property, target),
        }),
      );
    },
  };
}
