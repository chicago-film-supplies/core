import { assertEquals } from "@std/assert";
import { PERMISSIONS, type Permission } from "../src/schemas/permissions.ts";
import {
  BOOKINGS_LADDER_SEARCH_FILTERS,
  SEARCH_PERMISSION_BY_ALIAS,
  typesenseSchemas,
  type TypesenseAlias,
} from "../src/schemas/typesense/mod.ts";

const PERMISSION_SET: ReadonlySet<Permission> = new Set(PERMISSIONS);

/**
 * The aliases whose rows a scoped key must FILTER, so they map through their own
 * table rather than {@link SEARCH_PERMISSION_BY_ALIAS} (an entry there would mint
 * an unfiltered key). Stated as a literal: a new entry is a decision.
 */
const FILTERED_ALIASES: ReadonlySet<TypesenseAlias> = new Set(["bookings"]);

/** Narrows a registry key (which `Object.keys` widens to string) back to the alias union. */
function isAlias(key: string): key is TypesenseAlias {
  return Object.hasOwn(typesenseSchemas, key);
}

Deno.test("every enabled Typesense alias has a .search permission mapping", () => {
  for (const alias of Object.keys(typesenseSchemas).filter(isAlias)) {
    const config = typesenseSchemas[alias];
    if (config.enabled === false) continue;
    if (FILTERED_ALIASES.has(alias)) {
      assertEquals(SEARCH_PERMISSION_BY_ALIAS[alias], undefined, `${alias} is filtered per ladder; an unfiltered mapping leaks rows`);
      continue;
    }
    const perm = SEARCH_PERMISSION_BY_ALIAS[alias];
    assertEquals(
      typeof perm,
      "string",
      `${alias}: missing entry in SEARCH_PERMISSION_BY_ALIAS — add a .search permission to permissions.ts and map it here`,
    );
  }
});

Deno.test("every SEARCH_PERMISSION_BY_ALIAS and ladder-filter permission exists in PERMISSIONS", () => {
  for (const { permission } of BOOKINGS_LADDER_SEARCH_FILTERS) {
    assertEquals(PERMISSION_SET.has(permission), true, `bookings filter: "${permission}" is not in the PERMISSIONS catalog`);
  }
  for (const [alias, perm] of Object.entries(SEARCH_PERMISSION_BY_ALIAS)) {
    if (!perm) continue;
    assertEquals(
      PERMISSION_SET.has(perm),
      true,
      `${alias}: mapped permission "${perm}" is not in the PERMISSIONS catalog`,
    );
  }
});

Deno.test("every .search permission in the catalog is referenced by an alias", () => {
  const mappedPerms = new Set([
    ...Object.values(SEARCH_PERMISSION_BY_ALIAS).filter((p): p is Permission => typeof p === "string"),
    ...BOOKINGS_LADDER_SEARCH_FILTERS.map((f) => f.permission),
  ]);
  for (const perm of PERMISSIONS) {
    if (!perm.endsWith(".search")) continue;
    assertEquals(
      mappedPerms.has(perm),
      true,
      `${perm}: cataloged but not mapped from any Typesense alias — add a SEARCH_PERMISSION_BY_ALIAS entry or remove the permission`,
    );
  }
});
