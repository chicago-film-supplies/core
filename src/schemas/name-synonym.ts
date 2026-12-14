/**
 * NameSynonym document schema — Firestore collection: name-synonyms
 *
 * One group of first names that mean the same person to a SEARCH: Tim ↔ Timothy,
 * for everyone. The whole collection is pushed to Typesense as one synonym set
 * (`PERSON_NAMES_SYNONYM_SET`), which every index carrying a person's name uses.
 *
 * A name that belongs to one person is not here. That is
 * `Contact.alternate_names`.
 *
 * - **One name may be in several groups.** Alex is in one with Alexander and one
 *   with Alexandra, which finds both without making those two find each other.
 * - **Delete is a real delete**, unlike `department-types`: nothing points at a
 *   group, so there is nothing a deleted one would strand.
 * - **No Typesense index of its own.** It is a short list read whole.
 */
import { z } from "zod";
import { FirestoreId } from "./_uid.ts";
import {
  ActorRef,
  type ActorRefType,
  type FirestoreTimestampType,
  foldPersonName,
  TimestampFields,
} from "./common.ts";

/** The fewest and most names in one group. */
export const NAME_SYNONYM_LIMITS: Readonly<{ min: number; max: number }> = { min: 2, max: 10 };

/** A name-synonym group in Firestore. */
export interface NameSynonym {
  uid: string;
  /** Single words, lower-case, sorted, with no repeat: {@link normalizeSynonymNames}. */
  names: string[];
  /**
   * {@link nameSynonymKey} of `names`. The uniqueness guard queries it by
   * EQUALITY, so a document without it would be a hole in uniqueness.
   */
  names_key: string;
  version: number;
  created_by: ActorRefType;
  updated_by: ActorRefType;
  created_at: FirestoreTimestampType;
  updated_at: FirestoreTimestampType;
}

/** The one stored form of a group: folded by `foldPersonName`, without repeats, sorted. */
export function normalizeSynonymNames(names: readonly string[]): string[] {
  // The default sort, by code unit: the result is a stored key, so it must not
  // depend on the runtime's locale.
  return [...new Set(names.map(foldPersonName))].sort();
}

/** The key two groups share exactly when they hold the same names. A name holds no space. */
export function nameSynonymKey(names: readonly string[]): string {
  return normalizeSynonymNames(names).join(" ");
}

/**
 * One word. A hyphen or a space would be split into two words by the search
 * index, and the group would then match either half.
 */
const SINGLE_WORD = /^[\p{L}\p{M}'’]+$/u;
const SINGLE_WORD_MESSAGE = "Each name must be a single word, letters only";

/** Zod schema for NameSynonym. */
export const NameSynonymSchema: z.ZodType<NameSynonym> = z.strictObject({
  uid: FirestoreId,
  names: z.array(z.string().max(50).regex(SINGLE_WORD, SINGLE_WORD_MESSAGE))
    .min(NAME_SYNONYM_LIMITS.min).max(NAME_SYNONYM_LIMITS.max)
    .meta({ column: true, label: "Names" }),
  names_key: z.string(),
  version: z.int().min(0).default(0),
  created_by: ActorRef.meta({ column: true, label: "Created By" }),
  updated_by: ActorRef.meta({ column: true, label: "Updated By" }),
  ...TimestampFields,
}).superRefine((doc, ctx) => {
  const names = normalizeSynonymNames(doc.names);
  if (names.length !== doc.names.length || names.some((name, i) => name !== doc.names[i])) {
    ctx.addIssue({
      code: "custom",
      path: ["names"],
      message: `names must be lower-case, sorted and unique: ${names.join(", ")}`,
    });
  }
  if (doc.names_key !== nameSynonymKey(doc.names)) {
    ctx.addIssue({
      code: "custom",
      path: ["names_key"],
      message: `names_key must be nameSynonymKey(names): "${nameSynonymKey(doc.names)}"`,
    });
  }
}).meta({
  title: "Name Synonym",
  collection: "name-synonyms",
  displayDefaults: {
    columns: ["names"],
    filters: {},
    sort: { column: "names", direction: "asc" },
  },
});

/** A group's names as typed, in any case and order, converted to the stored form. */
const SynonymNamesInput: z.ZodType<string[]> = z
  .array(z.string().trim().max(50).regex(SINGLE_WORD, SINGLE_WORD_MESSAGE))
  .max(NAME_SYNONYM_LIMITS.max)
  .transform(normalizeSynonymNames)
  .pipe(z.array(z.string()).min(NAME_SYNONYM_LIMITS.min, "Enter at least two different names"));

/** Input type for creating a name-synonym group. */
export interface CreateNameSynonymInputType {
  names: string[];
}
/** Input schema for creating a name-synonym group. */
export const CreateNameSynonymInput: z.ZodType<CreateNameSynonymInputType> = z.object({
  names: SynonymNamesInput,
});

/** Input type for updating a name-synonym group. `names` is the whole group. */
export interface UpdateNameSynonymInputType {
  uid: string;
  names: string[];
  version: number;
}
/** Input schema for updating a name-synonym group. */
export const UpdateNameSynonymInput: z.ZodType<UpdateNameSynonymInputType> = z.object({
  uid: FirestoreId,
  names: SynonymNamesInput,
  version: z.int().min(0),
});
