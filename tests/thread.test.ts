import { assertEquals } from "@std/assert";
import { ThreadSchema, UpdateThreadInput } from "../src/schemas/thread.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";
import { keyed } from "./helpers/source-keys.ts";

const validThread = {
  uid: "thread10000000000000",
  ...keyed([{ collection: "orders", uid: "order100000000000000" }]),
  title: null,
  last_message_at: null,
  last_message_preview: "",
  comment_count: 0,
  created_by: { uid: "user1000000000000000" },
  updated_by: { uid: "user1000000000000000" },
  created_at: mockTimestamp,
  updated_at: mockTimestamp,
};

Deno.test("ThreadSchema validates a default thread", () => {
  assertEquals(ThreadSchema.safeParse(validThread).success, true);
});

Deno.test("ThreadSchema accepts multi-source threads", () => {
  const doc = {
    ...validThread,
    ...keyed([
      { collection: "cards", uid: "card1000000000000000" },
      { collection: "orders", uid: "order100000000000000" },
    ]),
  };
  assertEquals(ThreadSchema.safeParse(doc).success, true);
});

Deno.test("ThreadSchema accepts an EventCardId composite uid (deterministic event-card thread)", () => {
  // Event-card threads are minted at id === card uid (see api-cloudrun
  // eventCardReconcile.eventCardThreadId) so churn reuses one stable doc.
  const doc = {
    ...validThread,
    uid: "order100000000000000:3f1c9b2e-5d4a-4c7b-9e18-2a6f0d3b7c51:start",
    ...keyed([
      { collection: "cards", uid: "order100000000000000:3f1c9b2e-5d4a-4c7b-9e18-2a6f0d3b7c51:start" },
      { collection: "orders", uid: "order100000000000000" },
    ]),
  };
  assertEquals(ThreadSchema.safeParse(doc).success, true);
});

Deno.test("ThreadSchema rejects a malformed composite uid", () => {
  const doc = { ...validThread, uid: "order100000000000000:0BIQ73UMiHTtd8mo0yNk:middle" };
  assertEquals(ThreadSchema.safeParse(doc).success, false);
});

Deno.test("ThreadSchema rejects empty sources array", () => {
  const doc = { ...validThread, ...keyed([]) };
  assertEquals(ThreadSchema.safeParse(doc).success, false);
});

Deno.test("ThreadSchema accepts non-null title", () => {
  const doc = { ...validThread, title: "Delivery planning" };
  assertEquals(ThreadSchema.safeParse(doc).success, true);
});

Deno.test("ThreadSchema rejects unknown properties", () => {
  const doc = { ...validThread, extra: "nope" };
  assertEquals(ThreadSchema.safeParse(doc).success, false);
});

Deno.test("UpdateThreadInput accepts null title", () => {
  assertEquals(UpdateThreadInput.safeParse({ title: null, version: 1 }).success, true);
});

Deno.test("UpdateThreadInput accepts string title", () => {
  assertEquals(UpdateThreadInput.safeParse({ title: "Renamed", version: 1 }).success, true);
});

Deno.test("UpdateThreadInput rejects missing version", () => {
  assertEquals(UpdateThreadInput.safeParse({ title: "Renamed" }).success, false);
});
