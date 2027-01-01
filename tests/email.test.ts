import { assertEquals, assertNotEquals } from "@std/assert";
import { z } from "zod";
import { EmailAddressInput, EmailListInput } from "../src/schemas/common.ts";
import { CreateContactInput, Email, normalizeEmail, RegisterInput, schemas } from "../src/schemas/mod.ts";

Deno.test("normalizeEmail trims and lower-cases, and is idempotent", () => {
  assertEquals(normalizeEmail("  Jane.Example@X.COM "), "jane.example@x.com");
  assertEquals(normalizeEmail(normalizeEmail(" A@B.co ")), "a@b.co");
});

Deno.test("an input email is stored in the normal form", () => {
  assertEquals(EmailAddressInput.parse(" Jane@X.com "), "jane@x.com");
  assertEquals(
    RegisterInput.parse({ email: "Jane@X.com", first_name: "Jane" }).email,
    "jane@x.com",
  );
  assertEquals(CreateContactInput.parse({ uid: "testcontact100000000", first_name: "Jane", emails: ["Jane@X.com"] }).emails, ["jane@x.com"]);
});

Deno.test("an input email still refuses what is not an address", () => {
  assertEquals(EmailAddressInput.safeParse("not an email").success, false);
  assertEquals(EmailAddressInput.safeParse("  ").success, false);
});

Deno.test("a stored email refuses a capital rather than converting it", () => {
  assertEquals(Email.safeParse("jane@x.com").success, true);
  const capital = Email.safeParse("Jane@x.com");
  assertEquals(capital.success, false);
  assertEquals(capital.error?.issues.map((i) => i.message), ["An email address is stored in lower case"]);
  assertEquals(Email.safeParse(" jane@x.com").success, false);
});

Deno.test("an email is still published and recognised as an email", () => {
  // `.lowercase()` alone publishes `format: "lowercase"`.
  assertEquals(z.toJSONSchema(Email).format, "email");
  assertEquals(z.toJSONSchema(EmailAddressInput, { io: "input" }).format, "email");
});

Deno.test("a list refuses two entries that are one address", () => {
  const result = EmailListInput.safeParse(["jane@x.com", "Jane@X.com "]);
  assertEquals(result.success, false);
  assertEquals(result.error?.issues[0].path, [1]);
  assertEquals(EmailListInput.parse(["jane@x.com", "john@x.com"]), ["jane@x.com", "john@x.com"]);
});

// deno-lint-ignore no-explicit-any
type AnyNode = any;

/** Every `email` field and `emails` element a schema reaches, as `[path, node]`. */
function emailNodes(node: AnyNode, path: string, stack: Set<unknown>, out: Array<[string, AnyNode]>): void {
  const def = node?._zod?.def;
  if (def === undefined || stack.has(node)) return;
  stack.add(node);
  for (const [key, member] of Object.entries<AnyNode>(def.type === "object" ? def.shape : {})) {
    const at = path === "" ? key : `${path}.${key}`;
    if (key === "email") out.push([at, member]);
    else if (key === "emails") out.push([at, member?._zod?.def?.element ?? member]);
    else emailNodes(member, at, stack, out);
  }
  for (const child of [def.innerType, def.element, def.in, def.out, def.left, def.right, def.valueType]) {
    emailNodes(child, path, stack, out);
  }
  for (const child of [...(def.options ?? []), ...(def.items ?? [])]) emailNodes(child, path, stack, out);
  if (def.type === "lazy") emailNodes(def.getter(), path, stack, out);
  stack.delete(node);
}

/** Why a stored email is unsafe, or null: it must check the format and change nothing. */
function storedEmailDefect(node: AnyNode): string | null {
  let def = node?._zod?.def;
  // `.optional()` / `.nullable()` wrap without converting.
  while (def?.type === "optional" || def?.type === "nullable") def = def.innerType._zod.def;
  if (def?.type !== "string") return `is a ${def?.type}, which can convert`;
  if (def.format !== "email") return "does not check the email format";
  const overwrites = (def.checks ?? []).some((c: AnyNode) => c._zod.def.check === "overwrite");
  return overwrites ? "overwrites the value" : null;
}

Deno.test("no stored email converts: the writer saves the object it was given, not the parsed one", () => {
  const found = new Map<string, string | null>();
  for (const [collection, schema] of Object.entries(schemas)) {
    const out: Array<[string, AnyNode]> = [];
    emailNodes(schema, "", new Set(), out);
    for (const [path, node] of out) found.set(`${collection}.${path}`, storedEmailDefect(node));
  }
  // Reached, or the walk is what passed.
  for (
    const path of [
      "contacts.emails",
      "organizations.emails",
      "users.email",
      "invites.email",
      "email-verifications.email",
    ]
  ) assertEquals(found.has(path), true, `the walk never reached ${path}`);
  assertEquals([...found].filter(([, defect]) => defect !== null), []);
});

Deno.test("plant: a converting, overwriting or unchecked stored email is refused", () => {
  assertEquals(storedEmailDefect(Email), null);
  assertNotEquals(storedEmailDefect(EmailAddressInput), null);
  assertNotEquals(storedEmailDefect(z.email().overwrite((v) => v.trim())), null);
  assertNotEquals(storedEmailDefect(z.string()), null);
});
