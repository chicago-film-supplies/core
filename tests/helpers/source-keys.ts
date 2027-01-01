import { type DocRefType, docRefKeys } from "../../src/schemas/mod.ts";

/** `sources` and the `query_by_sources` that mirrors it, for a hand-written record. */
export function keyed(sources: DocRefType[]): { sources: DocRefType[]; query_by_sources: string[] } {
  return { sources, query_by_sources: docRefKeys(sources) };
}
