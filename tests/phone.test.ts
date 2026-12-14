import { assertEquals, assertNotEquals } from "@std/assert";
import { formatPhone, parsePhone, phoneCountry, phoneSearchForms, phoneSearchQuery } from "../src/utils/phone.ts";
import { FORMAT_PHONE_CASES, PARSE_PHONE_CASES } from "../src/utils/phone-cases.ts";
import { z } from "zod";
import { PhoneInput } from "../src/schemas/common.ts";
import { Phone, schemas, UpdateCardInput, UpdateRecurrenceInput } from "../src/schemas/mod.ts";

for (const { name, text, expected } of PARSE_PHONE_CASES) {
  Deno.test(`parsePhone — ${name}`, () => assertEquals(parsePhone(text), expected));
}

for (const { name, text, expected } of FORMAT_PHONE_CASES) {
  Deno.test(`formatPhone — ${name}`, () => assertEquals(formatPhone(text), expected));
}

Deno.test("parsePhone returns E.164, and a second parse of it changes nothing", () => {
  const values = PARSE_PHONE_CASES.flatMap((c) => c.expected.ok ? [c.expected.value] : []);
  assertNotEquals(values.length, 0);
  for (const value of values) {
    assertEquals(z.e164().safeParse(value).success, true, value);
    assertEquals(parsePhone(value), { ok: true, value });
  }
});

Deno.test("what formatPhone prints parses back to the same number", () => {
  for (const { expected } of PARSE_PHONE_CASES) {
    if (expected.ok) assertEquals(parsePhone(formatPhone(expected.value)), expected);
  }
});

Deno.test("parsePhone gives one answer however often it is asked", () => {
  for (const { text, expected } of PARSE_PHONE_CASES) {
    for (let i = 0; i < 3; i++) assertEquals(parsePhone(text), expected);
  }
});

Deno.test("phoneCountry names the country a number was read as, or nothing", () => {
  const read = (text: string) => {
    const parsed = parsePhone(text);
    return parsed.ok ? phoneCountry(parsed.value) : null;
  };
  assertEquals(read("(312) 555-0142"), "United States");
  assertEquals(read("+1 416 555 0142"), "Canada");
  assertEquals(read("+44 20 7946 0958"), "United Kingdom");
  // Mexico City without its +52: the case an operator has to catch.
  assertEquals(read("55 1234 5678"), "United States");
  assertEquals(read("+52 55 1234 5678"), "Mexico");
  // International freephone, then two texts that are not E.164.
  assertEquals(phoneCountry("+80012345678"), null);
  assertEquals(phoneCountry("312-555-0142"), null);
  assertEquals(phoneCountry(""), null);
});

Deno.test("phoneSearchForms: a US and a UK number, without a repeated form", () => {
  assertEquals(phoneSearchForms("+13125550142"), ["13125550142", "3125550142", "5550142", "0142"]);
  assertEquals(phoneSearchForms("+442079460958"), ["442079460958", "2079460958", "9460958", "0958"]);
  assertEquals(phoneSearchForms("(312) 555-0142"), ["3125550142", "5550142", "0142"]);
  assertEquals(phoneSearchForms(""), []);
});

Deno.test("phoneSearchQuery: every way of typing a number begins one of its search forms", () => {
  const forms = phoneSearchForms("+13125550142");
  for (
    const query of ["3125550142", "312-555-0142", "+1 312 555 0142", "(312) 555-0142", "312.555.0142", "5550142", "555-0142", "(312", "+1 312 5", "+1 312 555"]
  ) {
    const digits = phoneSearchQuery(query);
    assertEquals(forms.some((form) => digits !== null && form.startsWith(digits)), true, `${query} → ${digits}`);
  }
});

Deno.test("phoneSearchQuery leaves a document number, an amount and a name alone", () => {
  for (const query of ["", "0142", "312", "1706-2", "1500.00", "1234567.89", "Nathan", "PO-212", "1,500.00", "+", "("]) {
    assertEquals(phoneSearchQuery(query), null, query);
  }
});

// ── The two schemas ──────────────────────────────────────────────────

Deno.test("Phone takes the finished form alone; PhoneInput converts to it and says why it cannot", () => {
  for (const { text, expected } of PARSE_PHONE_CASES) {
    assertEquals(Phone.safeParse(text).success, expected.ok && expected.value === text, text);
    const input = PhoneInput.safeParse(text);
    assertEquals(input.success ? input.data : null, expected.ok ? expected.value : null, text);
  }
  assertEquals(PhoneInput.safeParse("1-800-FLOWERS").error?.issues.map((i) => i.message), [
    "A phone number cannot contain letters",
  ]);
});

Deno.test("a typed phone is converted on a card and on a recurrence", () => {
  const destination = {
    uid: null,
    address: null,
    instructions: null,
    contact: {
      uid: "testcontact100000000",
      first_name: "Nate",
      middle_name: null,
      last_name: null,
      pronunciation: null,
      name: "Nate",
      phones: ["(312) 555-0142"],
    },
  };
  assertEquals(UpdateCardInput.parse({ version: 1, destination }).destination?.contact?.phones, ["+13125550142"]);
  assertEquals(
    UpdateRecurrenceInput.parse({ version: 1, prototype: { destination } }).prototype?.destination?.contact?.phones,
    ["+13125550142"],
  );
});

// deno-lint-ignore no-explicit-any
type AnyNode = any;

/** Every `phones` element a schema reaches, as `[path, element]`. */
function phoneElements(node: AnyNode, path: string, stack: Set<unknown>, out: Array<[string, AnyNode]>): void {
  const def = node?._zod?.def;
  if (def === undefined || stack.has(node)) return;
  stack.add(node);
  for (const [key, member] of Object.entries<AnyNode>(def.type === "object" ? def.shape : {})) {
    const at = path === "" ? key : `${path}.${key}`;
    if (key === "phones") out.push([at, member]);
    else phoneElements(member, at, stack, out);
  }
  for (const child of [def.innerType, def.element, def.in, def.out, def.left, def.right, def.valueType]) {
    phoneElements(child, path, stack, out);
  }
  for (const child of [...(def.options ?? []), ...(def.items ?? [])]) phoneElements(child, path, stack, out);
  if (def.type === "lazy") phoneElements(def.getter(), path, stack, out);
  stack.delete(node);
}

/** Why a stored `phones` list is unsafe, or null: its element must check E.164 and change nothing. */
function storedPhoneDefect(list: AnyNode): string | null {
  const def = list?._zod?.def;
  if (def?.type !== "array") return `is a ${def?.type}, not a plain array`;
  const element = def.element._zod.def;
  if (element.type !== "string") return `holds a ${element.type}, which can convert`;
  if (element.format !== "e164") return "does not check E.164";
  const overwrites = (element.checks ?? []).some((c: AnyNode) => c._zod.def.check === "overwrite");
  return overwrites ? "overwrites the value" : null;
}

Deno.test("no stored phone converts: the writer saves the object it was given, not the parsed one", () => {
  const found = new Map<string, string | null>();
  for (const [collection, schema] of Object.entries(schemas)) {
    const out: Array<[string, AnyNode]> = [];
    phoneElements(schema, "", new Set(), out);
    for (const [path, list] of out) found.set(`${collection}.${path}`, storedPhoneDefect(list));
  }
  // Reached, or the walk is what passed.
  for (
    const path of [
      "contacts.phones",
      "organizations.phones",
      "cards.destination.contact.phones",
      "recurrences.prototype.destination.contact.phones",
      ...["orders", "fulfillments", "invoices", "credit-notes", "purchases", "purchase-receipts", "purchase-bills", "purchase-credits"]
        .map((c) => `${c}.destinations.delivery.contact.phones`),
    ]
  ) assertEquals(found.has(path), true, `the walk never reached ${path}`);
  assertEquals([...found].filter(([, defect]) => defect !== null), []);
});

Deno.test("plant: a converting, overwriting or unchecked stored phone is refused", () => {
  assertEquals(storedPhoneDefect(z.array(Phone)), null);
  assertNotEquals(storedPhoneDefect(z.array(PhoneInput)), null);
  assertNotEquals(storedPhoneDefect(z.array(z.e164().overwrite((v) => v.trim()))), null);
  assertNotEquals(storedPhoneDefect(z.array(z.string())), null);
});
