import { assertEquals } from "@std/assert";
import type { OrgPathNodeType } from "../src/schemas/mod.ts";
import { roleChoiceNodes, roleChoiceProjects } from "../src/utils/organizations.ts";

/** A tree builder: each node is `[uid, derived]` under its parent's path. */
const seg = (uid: string, derived = false): OrgPathNodeType => ({ uid, name: uid, derived });
const node = (...path: OrgPathNodeType[]) => ({ uid: path.at(-1)!.uid, path });

const R = seg("R");
const D = seg("Ddefault", true); // the automatic (default) project
const P1 = seg("P1");
const P2 = seg("P2");
const P3 = seg("P3");

const root = node(R);
const defaultProject = node(R, D);
const defaultDept = node(R, D, seg("Dd1"));
const companyDept = [root, defaultProject, defaultDept];

Deno.test("roleChoiceNodes: no named project — the company covers the whole tree, (default) included", () => {
  const tree = companyDept;
  assertEquals(roleChoiceProjects(tree, "R"), []);
  assertEquals(roleChoiceNodes(tree, "R", { company: true, projects: [] }), ["Dd1", "Ddefault", "R"]);
  assertEquals(roleChoiceNodes(tree, "R", { company: false, projects: [] }), []);
});

Deno.test("roleChoiceNodes: one named project — the company covers it and its departments", () => {
  const tree = [...companyDept, node(R, P1), node(R, P1, seg("P1d1")), node(R, P1, seg("P1d2"))];
  assertEquals(roleChoiceProjects(tree, "R").map((n) => n.uid), ["P1"]);
  assertEquals(roleChoiceNodes(tree, "R", { company: true, projects: [] }), [
    "Dd1",
    "Ddefault",
    "P1",
    "P1d1",
    "P1d2",
    "R",
  ]);
});

Deno.test("roleChoiceNodes: three named projects — the company is the company itself, each project brings its departments", () => {
  const tree = [
    ...companyDept,
    node(R, P1),
    node(R, P1, seg("P1d1")),
    node(R, P2),
    node(R, P3),
    node(R, P3, seg("P3d1")),
    node(seg("Other")), // another tree: ignored
    node(seg("Other"), seg("OtherP")),
  ];
  assertEquals(roleChoiceProjects(tree, "R").map((n) => n.uid), ["P1", "P2", "P3"]);
  assertEquals(roleChoiceNodes(tree, "R", { company: true, projects: [] }), ["Dd1", "Ddefault", "R"]);
  assertEquals(roleChoiceNodes(tree, "R", { company: false, projects: ["P3"] }), ["P3", "P3d1"]);
  assertEquals(roleChoiceNodes(tree, "R", { company: false, projects: ["P1", "P2"] }), ["P1", "P1d1", "P2"]);
  // Select all: the company and every project that exists now.
  assertEquals(roleChoiceNodes(tree, "R", { company: true, projects: ["P1", "P2", "P3"] }), [
    "Dd1",
    "Ddefault",
    "P1",
    "P1d1",
    "P2",
    "P3",
    "P3d1",
    "R",
  ]);
});

Deno.test("roleChoiceNodes: a choice naming anything but a named project of this tree is refused", () => {
  const tree = [...companyDept, node(R, P1), node(R, P1, seg("P1d1")), node(R, P2), node(seg("Other"), seg("OtherP"))];
  for (const bad of ["R", "Ddefault", "Dd1", "P1d1", "OtherP", "missing"]) {
    assertEquals(roleChoiceNodes(tree, "R", { company: false, projects: [bad] }), null, bad);
  }
  // A root not in the list, or a non-root uid as the root.
  assertEquals(roleChoiceNodes(tree, "Nope", { company: true, projects: [] }), null);
  assertEquals(roleChoiceNodes(tree, "P1", { company: true, projects: [] }), null);
});
