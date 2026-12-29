/**
 * The two flat reverse indexes every document with destination pairs carries:
 * `query_by_destinations` and `query_by_contacts`. Firestore cannot filter on a
 * uid inside `destinations[]`, so a destination or contact merge finds the
 * documents that name a record through these lists, and deletes the record only
 * once no list names it (api-cloudrun#1734). A list that misses a uid would let
 * a merge delete a record still in use, which is why the document schemas refuse
 * one ({@link checkEndpointMirrors}).
 *
 * INTERNAL — not an entrypoint in `deno.json`'s `exports` map. It sits in
 * `schemas/` because the document refines call it and `schemas/` cannot import
 * from `utils/`. `schemas/mod.ts` exports {@link deriveEndpointMirrors} for the
 * writers.
 *
 * @module
 */
import type { z } from "zod";

/** The endpoint facts {@link deriveEndpointMirrors} reads: which address, and who to meet there. */
export interface EndpointMirrorEndpoint {
  uid?: string | null;
  contact?: { uid?: string | null } | null;
}

/** The destination-pair shape {@link deriveEndpointMirrors} reads, on either side. */
export interface EndpointMirrorPair {
  delivery?: EndpointMirrorEndpoint | null;
  collection?: EndpointMirrorEndpoint | null;
}

/** What {@link deriveEndpointMirrors} returns: both lists, so a writer cannot refresh one and forget the other. */
export interface EndpointMirrors {
  query_by_destinations: string[];
  query_by_contacts: string[];
}

/**
 * **The one author of a document's `query_by_destinations` and
 * `query_by_contacts`**, on both sides and in every role.
 *
 * Call it on the document about to be STORED. Each document's lists describe its
 * own pairs, and a projection may override a pair, so copying the order's or the
 * purchase's lists is wrong.
 *
 * - `query_by_destinations` — each `destinations/{uid}` an endpoint names, once,
 *   in first-seen order. An unplaced endpoint (`uid: null`) adds nothing.
 * - `query_by_contacts` — each endpoint's contact, then the document's
 *   `initiated_by` last.
 *
 * ⚠️ **`query_by_contacts` keeps duplicates.** Stored orders, fulfillments,
 * purchases and receipts already hold them, and removing them would rewrite the
 * field on every one the first time it is touched. `array-contains` does not care.
 *
 * `initiatedBy` is the document's `initiated_by`, on the four documents that have
 * one. Leave it out on a billing or credit document.
 */
export function deriveEndpointMirrors(
  destinations: ReadonlyArray<EndpointMirrorPair>,
  initiatedBy?: { uid: string } | null,
): EndpointMirrors {
  const places = new Set<string>();
  const contacts: string[] = [];
  for (const pair of destinations) {
    for (const endpoint of [pair.delivery, pair.collection]) {
      if (endpoint?.uid) places.add(endpoint.uid);
      if (endpoint?.contact?.uid) contacts.push(endpoint.contact.uid);
    }
  }
  if (initiatedBy) contacts.push(initiatedBy.uid);
  return { query_by_destinations: [...places], query_by_contacts: contacts };
}

/** The document keys {@link checkEndpointMirrors} compares. */
export interface EndpointMirroredDoc extends EndpointMirrors {
  destinations: ReadonlyArray<EndpointMirrorPair>;
  /** Only the initiator and custody documents carry it. */
  initiated_by?: { uid: string } | null;
}

/**
 * Refuse a document whose lists do not match its own pairs (and initiator).
 *
 * `query_by_destinations` lists each uid exactly once; `query_by_contacts` is
 * compared as a SET, because its author keeps duplicates. Order is not checked on
 * either.
 */
export function checkEndpointMirrors(doc: EndpointMirroredDoc, ctx: z.RefinementCtx): void {
  const want = deriveEndpointMirrors(doc.destinations, doc.initiated_by);

  const places = new Set(want.query_by_destinations);
  if (doc.query_by_destinations.length !== places.size || !sameSet(new Set(doc.query_by_destinations), places)) {
    ctx.addIssue({
      code: "custom",
      path: ["query_by_destinations"],
      message: "query_by_destinations must list exactly the distinct destinations the endpoints name",
    });
  }
  if (!sameSet(new Set(doc.query_by_contacts), new Set(want.query_by_contacts))) {
    ctx.addIssue({
      code: "custom",
      path: ["query_by_contacts"],
      message: "query_by_contacts must list exactly the endpoint contacts and the initiating contact",
    });
  }
}

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && [...a].every((uid) => b.has(uid));
}
