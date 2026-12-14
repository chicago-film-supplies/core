/**
 * Name-synonym propagation: none. Nothing stored points at a group, and its one
 * copy is the Typesense synonym set, which is replaced whole from a fresh read.
 *
 * To be traced from api-cloudrun's name-synonyms service, which ships with this.
 */
import type { PropagationModule, TransactionDefinition } from "./types.ts";

const createNameSynonymTransaction: TransactionDefinition = {
  id: "create-name-synonym",
  description:
    "Creates one group of names a search treats as the same. Propagates nothing. No two groups hold the same names; one name may be in several groups.",
  steps: [],
};

const updateNameSynonymTransaction: TransactionDefinition = {
  id: "update-name-synonym",
  description: "Replaces the names of one group. Propagates nothing.",
  steps: [],
};

const deleteNameSynonymTransaction: TransactionDefinition = {
  id: "delete-name-synonym",
  description:
    "Deletes one group. A real delete: nothing stored points at a group. Contacts found only through it are no longer found by it.",
  steps: [],
};

/** Everything `propagation/name-synonyms.ts` contributes to the catalog. */
export const nameSynonyms: PropagationModule = {
  rules: [],
  transactions: [createNameSynonymTransaction, updateNameSynonymTransaction, deleteNameSynonymTransaction],
};
