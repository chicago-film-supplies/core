/**
 * What to show for the person or bot behind an `ActorRef`.
 *
 * ```ts
 * import { actorLabel } from "@cfs/core/utils/actors";
 *
 * actorLabel(ref.uid, directoryName ?? ref.name);
 * ```
 *
 * A document stores who changed it as a uid, so every reader looks the name up.
 * This decides what to show when the lookup has no answer, so the API and the
 * manager say the same thing.
 *
 * @module
 */
import { FirestoreId } from "../schemas/_uid.ts";

const GITHUB_PREFIX = "github:";

/**
 * The name when there is one. Otherwise a uid that is not a user's id is its own
 * label: `migration-bot` reads "Migration Bot", and `github:<login>` reads as the
 * login. A user's id that nobody holds reads "Unknown user".
 */
export function actorLabel(uid: string, name?: string | null): string {
  if (name?.trim()) return name;
  if (uid.startsWith(GITHUB_PREFIX) && uid.length > GITHUB_PREFIX.length) return uid.slice(GITHUB_PREFIX.length);
  if (FirestoreId.safeParse(uid).success) return "Unknown user";
  const words = uid.split(/[-_\s]+/).filter((w) => w !== "");
  if (words.length === 0) return "Unknown user";
  return words.map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");
}
