import { assertEquals } from "@std/assert";
import type { OrgLevel, OrgPathNodeType } from "../src/schemas/mod.ts";
import { roleChoiceNodes, roleChoiceProjects } from "../src/utils/organizations.ts";

const seg = (uid: string, level: OrgLevel): OrgPathNodeType => ({ uid, name: uid, level });
const node = (...path: OrgPathNodeType[]) => ({ uid: path.at(-1)!.uid, path });

const R = seg("R", "organization");
const P1 = seg("P1", "project");
const P2 = seg("P2", "project");
const P3 = seg("P3", "project");
const dept = (uid: string) => seg(uid, "department");

const root = node(R);
/** A department directly under the company, at the position its projects have. */
const directDept = node(R, dept("Dd1"));
const company = [root, directDept];

Deno.test("roleChoiceNodes: no project — the company covers the whole tree, its direct departments included", () => {
  assertEquals(roleChoiceProjects(company, "R"), [], "a direct department is not a project");
  assertEquals(roleChoiceNodes(company, "R", { company: true, projects: [] }), ["Dd1", "R"]);
  assertEquals(roleChoiceNodes(company, "R", { company: false, projects: [] }), []);
});

Deno.test("roleChoiceNodes: one project — the company covers it and its departments", () => {
  const tree = [...company, node(R, P1), node(R, P1, dept("P1d1")), node(R, P1, dept("P1d2"))];
  assertEquals(roleChoiceProjects(tree, "R").map((n) => n.uid), ["P1"]);
  assertEquals(roleChoiceNodes(tree, "R", { company: true, projects: [] }), ["Dd1", "P1", "P1d1", "P1d2", "R"]);
});

Deno.test("roleChoiceNodes: three projects — the company is itself and its direct departments, each project brings its own", () => {
  const other = seg("Other", "organization");
  const tree = [
    ...company,
    node(R, P1),
    node(R, P1, dept("P1d1")),
    node(R, P2),
    node(R, P3),
    node(R, P3, dept("P3d1")),
    node(other), // another tree: ignored
    node(other, seg("OtherP", "project")),
  ];
  assertEquals(roleChoiceProjects(tree, "R").map((n) => n.uid), ["P1", "P2", "P3"]);
  assertEquals(roleChoiceNodes(tree, "R", { company: true, projects: [] }), ["Dd1", "R"]);
  assertEquals(roleChoiceNodes(tree, "R", { company: false, projects: ["P3"] }), ["P3", "P3d1"]);
  assertEquals(roleChoiceNodes(tree, "R", { company: false, projects: ["P1", "P2"] }), ["P1", "P1d1", "P2"]);
  // Select all: the company and every project that exists now.
  assertEquals(roleChoiceNodes(tree, "R", { company: true, projects: ["P1", "P2", "P3"] }), [
    "Dd1",
    "P1",
    "P1d1",
    "P2",
    "P3",
    "P3d1",
    "R",
  ]);
});

Deno.test("roleChoiceNodes: a choice naming anything but a project of this tree is refused", () => {
  const tree = [...company, node(R, P1), node(R, P1, dept("P1d1")), node(R, P2), node(seg("Other", "organization"), seg("OtherP", "project"))];
  for (const bad of ["R", "Dd1", "P1d1", "OtherP", "missing"]) {
    assertEquals(roleChoiceNodes(tree, "R", { company: false, projects: [bad] }), null, bad);
  }
  // A root not in the list, or a non-root uid as the root.
  assertEquals(roleChoiceNodes(tree, "Nope", { company: true, projects: [] }), null);
  assertEquals(roleChoiceNodes(tree, "P1", { company: true, projects: [] }), null);
});
