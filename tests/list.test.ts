import { assertEquals } from "@std/assert";
import { CreateListInput, ListSchema, UpdateListInput } from "../src/schemas/list.ts";
import { mockTimestamp } from "./helpers/timestamp.ts";

const validList = {
  uid: "list1000000000000000",
  name: "Field service",
  description: "Deliveries and pickups",
  icon: "truck",
  color: "#3b82f6",
  position: 1000,
  locked: [],
  created_by: { uid: "user1000000000000000", name: "Alex" },
  updated_by: { uid: "user1000000000000000", name: "Alex" },
  created_at: mockTimestamp,
  updated_at: mockTimestamp,
};

Deno.test("ListSchema validates a complete document", () => {
  assertEquals(ListSchema.safeParse(validList).success, true);
});

Deno.test("ListSchema rejects empty name", () => {
  const doc = { ...validList, name: "" };
  assertEquals(ListSchema.safeParse(doc).success, false);
});

Deno.test("ListSchema accepts null icon and color", () => {
  const doc = { ...validList, icon: null, color: null };
  assertEquals(ListSchema.safeParse(doc).success, true);
});

Deno.test("ListSchema rejects unknown properties", () => {
  const doc = { ...validList, extra: "nope" };
  assertEquals(ListSchema.safeParse(doc).success, false);
});

Deno.test("CreateListInput accepts minimal payload", () => {
  assertEquals(CreateListInput.safeParse({ name: "To do" }).success, true);
});

Deno.test("CreateListInput rejects empty name", () => {
  assertEquals(CreateListInput.safeParse({ name: "" }).success, false);
});

Deno.test("UpdateListInput accepts position-only payload", () => {
  assertEquals(UpdateListInput.safeParse({ position: 1500, version: 1 }).success, true);
});

Deno.test("UpdateListInput rejects missing version", () => {
  assertEquals(UpdateListInput.safeParse({ position: 1500 }).success, false);
});

Deno.test("ListSchema requires locked", () => {
  const { locked: _omitted, ...withoutLocked } = validList;
  assertEquals(ListSchema.safeParse(withoutLocked).success, false);
});

Deno.test("ListSchema requires description", () => {
  const { description: _omitted, ...withoutDescription } = validList;
  assertEquals(ListSchema.safeParse(withoutDescription).success, false);
});

Deno.test("ListSchema accepts known lock keys", () => {
  const doc = { ...validList, locked: ["list", "create_card", "delete_card"] };
  assertEquals(ListSchema.safeParse(doc).success, true);
});

Deno.test("ListSchema rejects unknown lock keys", () => {
  const doc = { ...validList, locked: ["bogus"] };
  assertEquals(ListSchema.safeParse(doc).success, false);
});

Deno.test("CreateListInput accepts locked", () => {
  const result = CreateListInput.safeParse({ name: "Field service", locked: ["create_card"] });
  assertEquals(result.success, true);
});

Deno.test("UpdateListInput accepts locked patch", () => {
  const result = UpdateListInput.safeParse({ locked: ["create_card"], version: 2 });
  assertEquals(result.success, true);
});

Deno.test("CreateListInput: uid is optional, and a malformed one is refused", () => {
  const input = { name: "To do" };
  const uid = "aB3dE5gH7jK9mN1pQ3rT";
  assertEquals(CreateListInput.parse(input).uid, undefined);
  assertEquals(CreateListInput.parse({ ...input, uid }).uid, uid);
  for (const bad of ["", "in-store", null]) {
    const result = CreateListInput.safeParse({ ...input, uid: bad });
    assertEquals(result.error?.issues.map((i) => i.path), [["uid"]], String(bad));
  }
});
