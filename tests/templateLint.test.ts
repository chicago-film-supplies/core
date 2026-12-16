/**
 * Tests for the extracted fixture lint (templates#195 Phase 3).
 *
 * ⭐ **Every check is asserted to FAIL on a document that should fail it, not
 * only to pass on a clean one.** A lint that cannot go red is not coverage, and
 * a fold this defensive — every sidecar field read through a structural
 * accessor that treats a wrong type as absent — has a real path to silently
 * checking nothing. The `examines what it claims` test at the bottom is the
 * guard against exactly that: it asserts the TALLIES, which is what makes a
 * vacuous run announce itself.
 */
import { assert, assertEquals } from "@std/assert";
import { FAKE_ORGANIZATIONS } from "../src/utils/fixture-pii.ts";
import {
  IDENTITY_CHECK,
  type LintFamily,
  lintFixture,
  lintFixtureSet,
  type LintSidecar,
  MIN_DESCRIPTION,
  stringLeaves,
} from "../src/utils/template-lint.ts";

// ── Fixtures for the fixture lint ───────────────────────────────────

/** A description long enough to satisfy check 3, so other checks are what fails. */
const GOOD_DESCRIPTION =
  "Covers the multi-destination path with two delivery windows, which no other fixture renders.";

function sidecar(over: Partial<LintSidecar> = {}): LintSidecar {
  return {
    collection_source: "orders",
    params: [],
    fixtures: [],
    ...over,
  };
}

/** A minimal document that is NOT a valid order — used where schema failure is the point. */
const NOT_AN_ORDER = { nonsense: true };

function family(over: Partial<LintFamily> = {}): LintFamily {
  return {
    gitPath: "quote",
    sidecar: sidecar(),
    fixtures: [],
    goldens: [],
    ...over,
  };
}

const checksIn = (findings: { check: string }[]) => new Set(findings.map((f) => f.check));

// ── Check 1: schema ─────────────────────────────────────────────────

Deno.test("check 1 — a fixture that does not satisfy its source schema is a finding", () => {
  const findings = lintFixture({
    gitPath: "quote",
    sidecar: sidecar(),
    fixture: { slug: "bad", ok: true, doc: NOT_AN_ORDER },
  });
  assert(checksIn(findings).has("schema"), "expected a schema finding");
});

Deno.test("check 1 — an unresolvable collection_source is a finding, not a crash", () => {
  // The original shape read the schema map directly, got `undefined`, and threw
  // a bare TypeError on `.safeParse`. Guarded before use.
  const findings = lintFixture({
    gitPath: "quote",
    sidecar: sidecar({ collection_source: "not-a-collection" }),
    fixture: { slug: "x", ok: true, doc: {} },
  });
  assert(
    findings.some((f) => f.check === "schema" && f.message.includes("TEMPLATE_COLLECTION_SCHEMAS")),
    "expected an unmapped-collection finding",
  );
});

Deno.test("check 1 — a missing collection_source is a finding", () => {
  const findings = lintFixture({
    gitPath: "quote",
    sidecar: sidecar({ collection_source: undefined }),
    fixture: { slug: "x", ok: true, doc: {} },
  });
  assert(findings.some((f) => f.message.includes("collection_source")));
});

Deno.test("check 1 — `movement-sessions` RESOLVES, and that is the api-cloudrun#700 regression", () => {
  // 🔴 The whole point of `templateSchemaFor` over the Firestore collection
  // registry. A template source names a document SHAPE and need not be a
  // collection: `movement-sessions` is a fold that is stored nowhere, and an
  // `isCollectionName` guard failed CLOSED on the receipt family's very first
  // fixture — a source the API's own write path validates fine.
  //
  // Asserted by the ABSENCE of an unmapped-collection finding: the empty doc
  // still fails the schema, which is a different check and is expected.
  const findings = lintFixture({
    gitPath: "receipt",
    sidecar: sidecar({ collection_source: "movement-sessions" }),
    fixture: { slug: "x", ok: true, doc: {} },
  });
  assert(
    !findings.some((f) => f.message.includes("has no schema")),
    "movement-sessions must resolve a schema — this is the #700 failure",
  );
});

Deno.test("check 1 — unparseable JSON is a finding, and stops that fixture", () => {
  const findings = lintFixture({
    gitPath: "quote",
    sidecar: sidecar(),
    fixture: { slug: "broken", ok: false, parseError: "Unexpected token }" },
  });
  assertEquals(findings.length, 1);
  assertEquals(findings[0].check, "json");
});

// ── Check 2: PII ────────────────────────────────────────────────────

Deno.test("check 2 — a customer email is a finding; a CFS one is not", () => {
  const withCustomer = lintFixture({
    gitPath: "quote",
    sidecar: sidecar(),
    fixture: { slug: "x", ok: true, doc: { contact: { email: "jane@example.com" } } },
  });
  assert(checksIn(withCustomer).has("pii"), "a non-CFS email must be a finding");

  const withOurs = lintFixture({
    gitPath: "quote",
    sidecar: sidecar(),
    fixture: { slug: "x", ok: true, doc: { contact: { email: "ops@chicagofilmsupplies.com" } } },
  });
  assert(!checksIn(withOurs).has("pii"), "our own domain is not customer PII");
});

Deno.test("check 2 — the 555-01xx fiction block is allowed, a real number is not", () => {
  const fiction = lintFixture({
    gitPath: "quote",
    sidecar: sidecar(),
    fixture: { slug: "x", ok: true, doc: { phone: "(312) 555-0142" } },
  });
  assert(!checksIn(fiction).has("pii"), "the NANP fiction block belongs in a fixture");

  const real = lintFixture({
    gitPath: "quote",
    sidecar: sidecar(),
    fixture: { slug: "x", ok: true, doc: { phone: "(312) 664-1234" } },
  });
  assert(checksIn(real).has("pii"), "a real-looking number must be a finding");
});

Deno.test("check 2 — E.164 is recognized: fiction passes, a US or foreign number does not", () => {
  const lint = (phone: string) =>
    checksIn(lintFixture({
      gitPath: "quote",
      sidecar: sidecar(),
      fixture: { slug: "x", ok: true, doc: { phone } },
    })).has("pii");
  assertEquals(lint("+13125550142"), false);
  assertEquals(lint("+13128183008"), false, "our own number");
  assertEquals(lint("+13126641234"), true);
  assertEquals(lint("+442079460958"), true);
});

Deno.test("check 2 — a ten-digit epoch is NOT a phone number", () => {
  // ⚠️ The reason the scan walks string LEAVES rather than raw text: every
  // Firestore `_seconds` epoch is exactly ten digits and `\b\d{10}\b` bites on
  // it. A numeric leaf is not a string and is never scanned.
  const findings = lintFixture({
    gitPath: "quote",
    sidecar: sidecar(),
    fixture: { slug: "x", ok: true, doc: { created_at: { _seconds: 1756944000, _nanoseconds: 0 } } },
  });
  assert(!checksIn(findings).has("pii"), "an epoch must not read as a phone number");
});

Deno.test("check 2 — a uuid is not a phone number", () => {
  const findings = lintFixture({
    gitPath: "quote",
    sidecar: sidecar(),
    fixture: { slug: "x", ok: true, doc: { uid: "1e3f5a7c-9b2d-4e6f-8a1c-3d5b7f9e2a4c" } },
  });
  assert(!checksIn(findings).has("pii"));
});

Deno.test("check 2 — PII is scanned even when the schema check already failed", () => {
  // A schema failure and a PII leak are independent. Returning early on the
  // first hides the second behind it — worst in exactly the case where both are
  // likely, a hand-pasted document.
  const findings = lintFixture({
    gitPath: "quote",
    sidecar: sidecar(),
    fixture: { slug: "x", ok: true, doc: { nonsense: true, email: "jane@example.com" } },
  });
  const checks = checksIn(findings);
  assert(checks.has("schema"), "expected the schema finding");
  assert(checks.has("pii"), "expected the PII finding ALONGSIDE it");
});

// ── Check 5a: undeclared param key ──────────────────────────────────

Deno.test("check 5a — a param key the family does not declare is a finding", () => {
  const findings = lintFixture({
    gitPath: "quote",
    sidecar: sidecar({
      params: [{ key: "hide_zero_priced_components", type: "boolean", default: false }],
      fixtures: [{ slug: "x", description: GOOD_DESCRIPTION, params: { typo_key: true } }],
    }),
    fixture: { slug: "x", ok: true, doc: NOT_AN_ORDER },
  });
  assert(checksIn(findings).has("param-declared"));
});

Deno.test("check 5a — a declared key is not a finding, and is NOT graduation-scoped", () => {
  // Unscoped on purpose: an undeclared key is a typo, and `resolveRenderParams`
  // throws on one, taking the family's whole visual-diff run with it. So it must
  // fire on a family with no goldens at all.
  const declared = lintFixture({
    gitPath: "quote",
    sidecar: sidecar({
      params: [{ key: "hide_zero_priced_components", type: "boolean" }],
      fixtures: [{ slug: "x", description: GOOD_DESCRIPTION, params: { hide_zero_priced_components: true } }],
    }),
    fixture: { slug: "x", ok: true, doc: NOT_AN_ORDER },
  });
  assert(!checksIn(declared).has("param-declared"));

  const ungraduated = lintFixtureSet({
    families: [family({
      sidecar: sidecar({
        params: [],
        fixtures: [{ slug: "x", description: GOOD_DESCRIPTION, params: { anything: true } }],
      }),
      fixtures: [{ slug: "x", ok: true, doc: NOT_AN_ORDER }],
      goldens: [], // no baseline anywhere — NOT graduated
    })],
  });
  assert(
    checksIn(ungraduated.findings).has("param-declared"),
    "5a must fire on an ungraduated family",
  );
});

// ── Check 3: the coverage argument ──────────────────────────────────

Deno.test("check 3 — a missing or placeholder description is a finding", () => {
  const missing = lintFixtureSet({
    families: [family({
      sidecar: sidecar({ fixtures: [{ slug: "x" }] }),
      fixtures: [{ slug: "x", ok: true, doc: NOT_AN_ORDER }],
    })],
  });
  assert(checksIn(missing.findings).has("description"));

  const tooShort = lintFixtureSet({
    families: [family({
      sidecar: sidecar({ fixtures: [{ slug: "x", description: "covers stuff" }] }),
      fixtures: [{ slug: "x", ok: true, doc: NOT_AN_ORDER }],
    })],
  });
  assert(checksIn(tooShort.findings).has("description"));
  assert(GOOD_DESCRIPTION.length >= MIN_DESCRIPTION, "the good description must clear the bar");
});

// ── Check: sidecar <-> file drift, BOTH directions ──────────────────

Deno.test("drift — an entry with no file, and a file with no entry, are both findings", () => {
  const entryNoFile = lintFixtureSet({
    families: [family({
      sidecar: sidecar({ fixtures: [{ slug: "ghost", description: GOOD_DESCRIPTION }] }),
      fixtures: [],
    })],
  });
  assert(
    entryNoFile.findings.some((f) => f.check === "drift" && f.message.includes("does not exist")),
  );

  const fileNoEntry = lintFixtureSet({
    families: [family({
      sidecar: sidecar({ fixtures: [] }),
      fixtures: [{ slug: "orphan", ok: true, doc: NOT_AN_ORDER }],
    })],
  });
  assert(
    fileNoEntry.findings.some((f) => f.check === "drift" && f.message.includes("not listed")),
  );
});

// ── Check 4: golden parity ──────────────────────────────────────────

Deno.test("check 4 — on a GRADUATED family, a fixture with no baseline is a finding", () => {
  const report = lintFixtureSet({
    families: [family({
      sidecar: sidecar({
        fixtures: [
          { slug: "covered", description: GOOD_DESCRIPTION },
          { slug: "ungated", description: GOOD_DESCRIPTION },
        ],
      }),
      fixtures: [
        { slug: "covered", ok: true, doc: NOT_AN_ORDER },
        { slug: "ungated", ok: true, doc: NOT_AN_ORDER },
      ],
      goldens: [{ branch: "main", slugs: ["covered"] }],
    })],
  });
  assert(
    report.findings.some((f) => f.check === "golden-parity" && f.message.includes("missing")),
  );
});

Deno.test("check 4 — an orphaned baseline is a finding", () => {
  const report = lintFixtureSet({
    families: [family({
      sidecar: sidecar({ fixtures: [{ slug: "live", description: GOOD_DESCRIPTION }] }),
      fixtures: [{ slug: "live", ok: true, doc: NOT_AN_ORDER }],
      goldens: [{ branch: "main", slugs: ["live", "renamed-away"] }],
    })],
  });
  assert(
    report.findings.some((f) => f.check === "golden-parity" && f.message.includes("orphaned")),
  );
});

Deno.test("check 4 — an UNGRADUATED family is silent, and an empty tree is not a graduation", () => {
  // This is what keeps the empty `goldens/sandbox/` quiet (templates#118)
  // without the check knowing anything about which branch is which.
  const report = lintFixtureSet({
    families: [family({
      sidecar: sidecar({ fixtures: [{ slug: "x", description: GOOD_DESCRIPTION }] }),
      fixtures: [{ slug: "x", ok: true, doc: NOT_AN_ORDER }],
      goldens: [{ branch: "sandbox", slugs: [] }],
    })],
  });
  assert(!checksIn(report.findings).has("golden-parity"));
  assertEquals(report.tally.goldenTrees, [], "an empty tree must not count as compared");
});

// ── Check 4b: the render-frame goldens ──────────────────────────────
//
// ⭐ **The load-bearing test is the SILENCE one**, not the two findings. Every
// registered family declares a `render.footer` and none had a baseline for it
// when this arm shipped, so a rule keyed on the declaration would have reddened
// `templates-lint` — required on `main` — for every family at once. The
// no-baselines case is the assertion that it did not.

/** A family whose sidecar declares the shared footer frame. */
function footerFamily(over: Partial<LintFamily> = {}): LintFamily {
  return family({
    sidecar: sidecar({
      fixtures: [{ slug: "live", description: GOOD_DESCRIPTION }],
      render: { footer: "partials/shared/footer.eta" },
    }),
    fixtures: [{ slug: "live", ok: true, doc: NOT_AN_ORDER }],
    ...over,
  });
}

Deno.test("check 4b — a declared frame with NO baseline anywhere is silent", () => {
  const report = lintFixtureSet({
    families: [footerFamily({ goldens: [{ branch: "main", slugs: ["live"] }] })],
  });
  assertEquals(
    report.findings.filter((f) => f.check === "golden-parity"),
    [],
    "a family that has graduated its FIXTURES but not its FRAMES must stay quiet",
  );
});

Deno.test("check 4b — a frame baseline is NOT read as an orphaned fixture", () => {
  // The partition. Without it `_footer` falls through to the fixture arm, which
  // has no fixture file of that name to match it against — there is none, and
  // the reserved-slug arm below is what keeps it that way.
  const report = lintFixtureSet({
    families: [footerFamily({
      goldens: [{ branch: "main", slugs: ["live", "_footer"] }],
    })],
  });
  assertEquals(report.findings.filter((f) => f.check === "golden-parity"), []);
});

Deno.test("check 4b — once a frame baseline exists, a MISSING one is a finding", () => {
  const report = lintFixtureSet({
    families: [footerFamily({
      sidecar: sidecar({
        fixtures: [{ slug: "live", description: GOOD_DESCRIPTION }],
        render: { footer: "partials/shared/footer.eta", header: "partials/quote/header.eta" },
      }),
      goldens: [{ branch: "main", slugs: ["live", "_footer"] }],
    })],
  });
  const missing = report.findings.filter((f) =>
    f.check === "golden-parity" && f.message.includes("missing")
  );
  assertEquals(missing.length, 1);
  assertEquals(missing[0].file, "goldens/main/quote/_header.png");
});

Deno.test("check 4b — a baseline for a frame the sidecar no longer declares is orphaned", () => {
  const report = lintFixtureSet({
    families: [family({
      sidecar: sidecar({ fixtures: [{ slug: "live", description: GOOD_DESCRIPTION }] }),
      fixtures: [{ slug: "live", ok: true, doc: NOT_AN_ORDER }],
      goldens: [{ branch: "main", slugs: ["live", "_footer"] }],
    })],
  });
  const orphaned = report.findings.filter((f) =>
    f.check === "golden-parity" && f.message.includes("orphaned")
  );
  assertEquals(orphaned.length, 1);
  assertEquals(orphaned[0].file, "goldens/main/quote/_footer.png");
});

Deno.test("check 4b — the frame guard is PER TREE, like the fixture arms", () => {
  // `main` blessed, `sandbox` mid-bless. Saying "missing" on `sandbox` would be
  // reporting the press that is in flight.
  const report = lintFixtureSet({
    families: [footerFamily({
      goldens: [
        { branch: "main", slugs: ["live", "_footer"] },
        { branch: "sandbox", slugs: ["live"] },
      ],
    })],
  });
  assertEquals(report.findings.filter((f) => f.check === "golden-parity"), []);
});

Deno.test("check 4b — an EMPTY frame key is not a declaration", () => {
  // `extractRenderConfig` resolves the key out of the content map, so a blank
  // one can never produce a frame. Asking for its baseline would be asking for
  // a golden of something that does not render.
  const report = lintFixtureSet({
    families: [footerFamily({
      sidecar: sidecar({
        fixtures: [{ slug: "live", description: GOOD_DESCRIPTION }],
        render: { footer: "" },
      }),
      goldens: [{ branch: "main", slugs: ["live", "_footer"] }],
    })],
  });
  const orphaned = report.findings.filter((f) => f.check === "golden-parity");
  assertEquals(orphaned.length, 1);
  assert(orphaned[0].message.includes("orphaned"));
});

Deno.test("check 4b — a fixture may not take a frame's reserved slug", () => {
  const report = lintFixtureSet({
    families: [family({
      sidecar: sidecar({
        fixtures: [{ slug: "_footer", description: GOOD_DESCRIPTION }],
        render: { footer: "partials/shared/footer.eta" },
      }),
      fixtures: [{ slug: "_footer", ok: true, doc: NOT_AN_ORDER }],
    })],
  });
  assert(
    report.findings.some((f) =>
      f.check === "golden-parity" && f.message.includes("reserved golden slug")
    ),
  );
});

// ── Check 5b: param coverage ────────────────────────────────────────

Deno.test("check 5b — a declared boolean param with only one state rendered is a finding", () => {
  const report = lintFixtureSet({
    families: [family({
      sidecar: sidecar({
        params: [{ key: "hide_zero_priced_components", type: "boolean", default: false }],
        fixtures: [{ slug: "x", description: GOOD_DESCRIPTION }],
      }),
      fixtures: [{ slug: "x", ok: true, doc: NOT_AN_ORDER }],
      goldens: [{ branch: "main", slugs: ["x"] }],
    })],
  });
  assert(
    report.findings.some((f) => f.check === "param-coverage" && f.message.includes("true")),
    "the un-rendered `true` state must be reported",
  );
});

Deno.test("check 5b — both states rendered clears it", () => {
  const report = lintFixtureSet({
    families: [family({
      sidecar: sidecar({
        params: [{ key: "hide_zero_priced_components", type: "boolean", default: false }],
        fixtures: [
          { slug: "shown", description: GOOD_DESCRIPTION },
          { slug: "hidden", description: GOOD_DESCRIPTION, params: { hide_zero_priced_components: true } },
        ],
      }),
      fixtures: [
        { slug: "shown", ok: true, doc: NOT_AN_ORDER },
        { slug: "hidden", ok: true, doc: NOT_AN_ORDER },
      ],
      goldens: [{ branch: "main", slugs: ["shown", "hidden"] }],
    })],
  });
  assert(!checksIn(report.findings).has("param-coverage"));
});

Deno.test("check 5b — graduation-scoped: an ungraduated family is not asked", () => {
  const report = lintFixtureSet({
    families: [family({
      sidecar: sidecar({
        params: [{ key: "hide_zero_priced_components", type: "boolean", default: false }],
        fixtures: [{ slug: "x", description: GOOD_DESCRIPTION }],
      }),
      fixtures: [{ slug: "x", ok: true, doc: NOT_AN_ORDER }],
      goldens: [],
    })],
  });
  assert(!checksIn(report.findings).has("param-coverage"));
  assertEquals(report.tally.paramStates, 0, "and the tally must say it asked nothing");
});

// ── The packing-list case the plan doc singled out ──────────────────

Deno.test("a registered family with NO fixtures is reported as ungated, and is NOT a finding", () => {
  // 🔴 `packing-list` registered 2026-09-05 with zero fixtures and zero goldens
  // while the lint's success line read "23 fixture(s) across 2 family(ies)" —
  // four families existing and one of them rendering in production ungated.
  // The disk script derived families from `fixtures/` directories, so it could
  // not express this state at all. Taking the family list as a SEPARATE input
  // is what makes it expressible.
  const report = lintFixtureSet({
    families: [
      family({ gitPath: "quote", fixtures: [], goldens: [] }),
      family({ gitPath: "packing-list", fixtures: [], goldens: [] }),
    ],
  });
  assertEquals(report.ungatedFamilies.sort(), ["packing-list", "quote"]);
  assertEquals(report.findings.length, 0, "a family mid-build must not be a finding");
  assertEquals(report.tally.families, 2, "but it must be COUNTED");
});

Deno.test("a family with fixtures and NO golden tree is reported, and is NOT a finding", () => {
  // 🔴 templates#256, measured on `statement` (templates#252 → #254): it landed
  // on `main` with two fixtures and zero goldens, and appeared in NEITHER
  // report — out of `ungatedFamilies` because it has fixtures, out of
  // `goldenTrees` because it has no baseline, and check 4 is graduation-scoped
  // so it stays quiet by design. An hour before those fixtures landed the same
  // family WAS reported. Committing a fixture set made it less observed.
  const report = lintFixtureSet({
    families: [
      family({
        gitPath: "statement",
        sidecar: sidecar({ fixtures: [{ slug: "x", description: GOOD_DESCRIPTION }] }),
        fixtures: [{ slug: "x", ok: true, doc: NOT_AN_ORDER }],
        goldens: [],
      }),
    ],
  });
  assertEquals(report.fixturedUngatedFamilies, ["statement"]);
  assertEquals(report.ungatedFamilies, [], "it HAS fixtures, so not that report");
  assertEquals(report.tally.goldenTrees, [], "and it has not graduated");
  assert(
    !checksIn(report.findings).has("golden-parity"),
    "reporting it must not turn the graduation-scoped check into a finding",
  );
});

Deno.test("…and the two reports are DISJOINT — a family with no fixtures is only in the first", () => {
  const report = lintFixtureSet({
    families: [family({ gitPath: "receipt", fixtures: [], goldens: [] })],
  });
  assertEquals(report.ungatedFamilies, ["receipt"]);
  assertEquals(
    report.fixturedUngatedFamilies,
    [],
    "no fixtures means the OTHER report owns it — a caller printing both must not double-count",
  );
});

Deno.test("🔴 a tree holding ONLY render frames is not a graduation, so the family still reports", () => {
  // The predicate is `graduatedAnywhere`, not `goldens.length`. A golden tree
  // can exist and contain nothing but `<slug>._footer.png` render frames, which
  // the graduation loop skips (`pngs.size === 0` ⇒ "an empty tree is not a
  // graduation"). A length test would call this family gated while nothing
  // gates what it renders — the exact state templates#256 exists to surface.
  const report = lintFixtureSet({
    families: [
      family({
        gitPath: "statement",
        sidecar: sidecar({ fixtures: [{ slug: "x", description: GOOD_DESCRIPTION }] }),
        fixtures: [{ slug: "x", ok: true, doc: NOT_AN_ORDER }],
        // `_footer` — the RESERVED frame slug is a bare leading underscore, one
        // per family, NOT `<slug>._footer`. Written the wrong way first, and
        // this test failed loudly rather than passing for the wrong reason.
        goldens: [{ branch: "main", slugs: ["_footer"] }],
      }),
    ],
  });
  assertEquals(report.tally.goldenTrees, [], "a frames-only tree is not a graduation");
  assertEquals(
    report.fixturedUngatedFamilies,
    ["statement"],
    "so the family must still be reported, however many PNGs the tree holds",
  );
});

Deno.test("a fixtures directory with no family sidecar IS a finding", () => {
  const report = lintFixtureSet({ families: [family({ sidecar: null })] });
  assert(checksIn(report.findings).has("sidecar"));
});

// ── Check 2b's partition — the half a `severity` assertion cannot see ──

Deno.test("check 2b — an unmasked leaf BLOCKS, and never lands in advisories", () => {
  // 🔴 This is the flip (2026-09-06), asserted where it is actually consumed.
  // `lintFixture` returning `severity: undefined` is necessary and not
  // sufficient: what CI and the manager read is the PARTITION `lintFixtureSet`
  // performs, and a re-added `"advisory"` argument would move a real leak into
  // an array `api-cloudrun`'s `familyLintOutcome` drops entirely — green
  // everywhere, reported nowhere. `subject` is `pii: "mask"` and routes to
  // `text`, whose only fake is the self-announcing filler, so a real sentence
  // there cannot have been masked.
  const report = lintFixtureSet({
    families: [
      family({
        sidecar: sidecar({ fixtures: [{ slug: "leaky", description: GOOD_DESCRIPTION }] }),
        fixtures: [{ slug: "leaky", ok: true, doc: { subject: "Riverwalk Summer Series" } }],
      }),
    ],
  });
  assert(checksIn(report.findings).has("pii-mask"), "expected a BLOCKING pii-mask finding");
  assertEquals(report.advisories, [], "nothing produces an advisory since the flip");
  assertEquals(report.tally.maskLeaves.notMasked, 1);
});

Deno.test("check 2b — a leaf drawn from the vocabularies clears it", () => {
  // The other direction, so the test above cannot pass by the check being
  // unconditional. The filler is what `fakeForMask` mints for the `text`
  // category, and it is accepted for every category by design.
  const report = lintFixtureSet({
    families: [
      family({
        sidecar: sidecar({ fixtures: [{ slug: "clean", description: GOOD_DESCRIPTION }] }),
        fixtures: [{ slug: "clean", ok: true, doc: { subject: "Sample text for subject" } }],
      }),
    ],
  });
  assert(!checksIn(report.findings).has("pii-mask"), "a filler is a valid mask");
  assertEquals(report.tally.maskLeaves.notMasked, 0);
  assertEquals(report.tally.maskLeaves.masked, 1, "and it was actually EXAMINED");
});

/** A `pick-sheets` sidecar — the one source whose `scope.name` survives core#92. */
const PICK_SHEET_SIDECAR = (slug: string) =>
  sidecar({
    collection_source: "pick-sheets",
    fixtures: [{ slug, description: GOOD_DESCRIPTION }],
  });

Deno.test("check 2b — the oracle routes `scope.name` on its SIBLING, as the masker does", () => {
  // 🔴 The regression this closes: `maskVerdict` and `categoryForField` were
  // called without `siblings`, so every discriminated leaf fell through to
  // `text` — whose only legal value is the filler. `DISCRIMINANT_CATEGORY`
  // routes `scope.name` by `kind`, so on a `kind: "organization"` sheet the
  // masker mints a FAKE_ORGANIZATIONS entry and the blind oracle called it a
  // leak. A correctly masked corpus could not pass its own gate.
  const report = lintFixtureSet({
    families: [
      family({
        gitPath: "pick-sheet",
        sidecar: PICK_SHEET_SIDECAR("org-scope"),
        fixtures: [{
          slug: "org-scope",
          ok: true,
          doc: {
            scope: {
              kind: "organization",
              uid: "s7WXepzsnaTbaKF0Et1T",
              name: "Rooksbridge Media Group",
              uids: ["s7WXepzsnaTbaKF0Et1T"],
            },
          },
        }],
      }),
    ],
  });
  assert(
    !checksIn(report.findings).has("pii-mask"),
    "an organization fake is what the masker produces for a kind:organization scope",
  );
  assertEquals(report.tally.maskLeaves.notMasked, 0);
  assertEquals(report.tally.maskLeaves.masked, 1, "and the leaf was actually EXAMINED");
});

Deno.test("check 2b — routing by sibling still CATCHES the other arm", () => {
  // The direction that stops the fix above from being "accept everything".
  // `kind: "destination"` routes the same leaf to `address_full`, which decides
  // on segment 0 — so a real street address there is still a leak, and the
  // organization vocabulary must not rescue it either.
  const report = lintFixtureSet({
    families: [
      family({
        gitPath: "pick-sheet",
        sidecar: PICK_SHEET_SIDECAR("dest-scope"),
        fixtures: [{
          slug: "dest-scope",
          ok: true,
          doc: {
            scope: {
              kind: "destination",
              uid: "x07P9fuCbGctZmB4zqhg",
              name: "2621 W 15th Pl, Chicago, IL 60608",
              uids: ["x07P9fuCbGctZmB4zqhg"],
            },
          },
        }],
      }),
    ],
  });
  assert(checksIn(report.findings).has("pii-mask"), "a real street in a destination scope is a leak");
  assertEquals(report.tally.maskLeaves.notMasked, 1);
  assert(
    report.findings.some((f) => f.check === "pii-mask" && f.message.includes("address_full")),
    "and the finding names the category the verdict was reached on, not `text`",
  );
});

// ── The tallies, which are what make a vacuous run visible ──────────

Deno.test("the report EXAMINES what it claims to examine", () => {
  // ⭐ Check 6 was retired cleanly only because it printed the number it had
  // compared, so the run after the fixtures were stripped read `0`. A check
  // that cannot fail is not coverage, and this test is what stops the fold
  // reporting a confident pass over nothing.
  const report = lintFixtureSet({
    families: [
      family({
        gitPath: "quote",
        sidecar: sidecar({
          params: [{ key: "hide_zero_priced_components", type: "boolean", default: false }],
          fixtures: [
            { slug: "a", description: GOOD_DESCRIPTION },
            { slug: "b", description: GOOD_DESCRIPTION, params: { hide_zero_priced_components: true } },
          ],
        }),
        fixtures: [
          { slug: "a", ok: true, doc: NOT_AN_ORDER },
          { slug: "b", ok: true, doc: NOT_AN_ORDER },
        ],
        goldens: [{ branch: "main", slugs: ["a", "b"] }],
      }),
      family({ gitPath: "packing-list", sidecar: sidecar(), fixtures: [], goldens: [] }),
    ],
  });
  assertEquals(report.tally.families, 2);
  assertEquals(report.tally.fixtures, 2);
  assertEquals(report.tally.descriptions, 2);
  assertEquals(report.tally.goldenTrees, ["main/quote"]);
  assertEquals(report.tally.paramStates, 2, "one boolean param, asked at both states");
});

Deno.test("an empty family list examines nothing, and says so rather than passing", () => {
  const report = lintFixtureSet({ families: [] });
  assertEquals(report.findings.length, 0);
  assertEquals(report.tally.families, 0);
  assertEquals(report.tally.fixtures, 0);
  assertEquals(report.tally.goldenTrees, []);
});

// ── Structural robustness ───────────────────────────────────────────

Deno.test("a wrong-typed sidecar field is treated as absent, never thrown on", () => {
  // The sidecar arrives as `unknown`-shaped data read from a JSON file or a
  // draft content map. A wrong type is the lint's problem to survive, not to
  // crash on — check 1 is what reports the document being wrong.
  const report = lintFixtureSet({
    families: [family({
      sidecar: JSON.parse(JSON.stringify({
        collection_source: 42,
        params: "not an array",
        fixtures: [null, { slug: 7 }, { slug: "real", description: GOOD_DESCRIPTION }],
      })),
      fixtures: [{ slug: "real", ok: true, doc: NOT_AN_ORDER }],
    })],
  });
  assert(report.findings.some((f) => f.message.includes("collection_source")));
  assertEquals(report.tally.descriptions, 1, "only the one well-formed entry counts");
});

Deno.test("stringLeaves reaches into arrays and nested objects, and yields paths", () => {
  const leaves = [...stringLeaves({ a: ["x", { b: "y" }], c: 1, d: null })];
  assertEquals(leaves, [["a[0]", "x"], ["a[1].b", "y"]]);
});

// ── Check 3a: the entry against FixtureMetaSchema (core#104) ────────

const metaFindings = (entry: Record<string, unknown>) =>
  lintFixtureSet({
    families: [family({
      sidecar: sidecar({ fixtures: [entry] }),
      fixtures: [{ slug: String(entry.slug), ok: true, doc: NOT_AN_ORDER }],
    })],
  }).findings.filter((f) => f.check === "fixture-meta" || f.check === "description");

Deno.test("check 3a — a description one past the schema's max is a finding; at the max it is clean", () => {
  // templates PR #294: 2374 and 2063 characters were green in CI and refused by
  // the publish webhook. The bound is the schema's own, not a second literal.
  const over = metaFindings({ slug: "a", label: "A", description: "x".repeat(2001) });
  assertEquals(over.map((f) => f.check), ["fixture-meta"]);
  assert(over[0].message.includes("description"));
  assertEquals(metaFindings({ slug: "a", label: "A", description: "x".repeat(2000) }), []);
});

Deno.test("check 3a — label and slug bounds, and unknown keys, come from the schema too", () => {
  assertEquals(
    metaFindings({ slug: "a", label: "L".repeat(201), description: GOOD_DESCRIPTION }).length,
    1,
  );
  assertEquals(
    metaFindings({ slug: "s".repeat(101), label: "A", description: GOOD_DESCRIPTION }).length,
    1,
  );
  assertEquals(
    metaFindings({ slug: "a", label: "A", description: GOOD_DESCRIPTION, notes: "x" }).length,
    1,
  );
});

Deno.test("check 3a — a short or missing description is reported ONCE, by check 3", () => {
  assertEquals(metaFindings({ slug: "a", label: "A", description: "" }).map((f) => f.check), [
    "description",
  ]);
  assertEquals(metaFindings({ slug: "a", label: "A" }).map((f) => f.check), ["description"]);
});

// ── Check 2c: the organization bijection (templates#288) ────────────

const orgFixture = (path: { uid: string; name: string }[]) =>
  lintFixtureSet({
    families: [family({
      sidecar: sidecar({ fixtures: [{ slug: "o", label: "O", description: GOOD_DESCRIPTION }] }),
      fixtures: [{
        slug: "o",
        ok: true,
        doc: { counterparty: { uid: path[0].uid, path } },
      }],
    })],
  });

// 🔴 The flip (2026-10-22, core#137), asserted on the PARTITION as 2b's is: a
// re-added `"advisory"` argument would move a real breach into the array
// `api-cloudrun`'s `familyLintOutcome` drops — green everywhere, shown nowhere.
Deno.test("check 2c — one uid masked to two names BLOCKS, and never lands in advisories", () => {
  const report = orgFixture([
    { uid: "orgAAAAAAAAAAAAAAAAA", name: FAKE_ORGANIZATIONS[0] },
    { uid: "orgAAAAAAAAAAAAAAAAA", name: FAKE_ORGANIZATIONS[1] },
  ]);
  const identity = report.findings.filter((f) => f.check === IDENTITY_CHECK);
  assertEquals(identity.length, 1, "expected one BLOCKING pii-identity finding");
  assert(identity[0].message.includes("orgAAAAAAAAAAAAAAAAA"));
  assertEquals(report.advisories, [], "nothing produces an advisory since the flip");
  assert(report.tally.maskLeaves.examined >= 2, "the org leaves were actually walked");
});

Deno.test("check 2c — two uids under one name BLOCKS; a clean chain does not", () => {
  const shared = orgFixture([
    { uid: "orgAAAAAAAAAAAAAAAAA", name: FAKE_ORGANIZATIONS[0] },
    { uid: "orgBBBBBBBBBBBBBBBBB", name: FAKE_ORGANIZATIONS[0] },
  ]);
  assert(checksIn(shared.findings).has(IDENTITY_CHECK), "expected a BLOCKING pii-identity finding");
  assertEquals(shared.advisories, []);
  const clean = orgFixture([
    { uid: "orgAAAAAAAAAAAAAAAAA", name: FAKE_ORGANIZATIONS[0] },
    { uid: "orgBBBBBBBBBBBBBBBBB", name: FAKE_ORGANIZATIONS[1] },
  ]);
  assert(!checksIn(clean.findings).has(IDENTITY_CHECK));
  assertEquals(clean.advisories, []);
  assert(clean.tally.maskLeaves.examined >= 2, "and it examined the same leaves");
});
