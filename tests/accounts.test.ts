/**
 * Which accounts a line may post to (`utils/accounts.ts`, core#177), over the
 * chart of accounts prod held on 2026-12-28 plus the two pass-through accounts
 * created in Xero that day. Names on bank and customer accounts are masked; the
 * rule reads none.
 */
import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  COA_ASSET_CODES,
  COA_EXPENSED_ASSET_CODES,
  type ChartOfAccounts,
  DEFAULT_REVENUE_ACCOUNTS,
  DOC_LINE_ITEM_TYPES,
  UpdateChartOfAccountsInput,
} from "../src/schemas/mod.ts";
import {
  type AccountForUse,
  accountRefusal,
  accountSideBar,
  type AccountUse,
  initialSides,
} from "../src/utils/accounts.ts";
import { DEFAULT_SALE_COA_COST } from "../src/utils/cogs.ts";

/** What the lists core deleted in core#177 allowed, kept here so the seed and the predicate are held to them. */
const COA_REVENUE_CODES: readonly number[] = [2210, 2800, 4000, 4100, 4110, 4120, 4130, 4140, 4150, 4200, 4210, 4700, 4800];
const COA_COST_CODES: readonly number[] = [5000, 5001, 5100, 5150, 5200, 5300, 5400, 5500, 5600, 5700];

const CHART: readonly (readonly [number, string, ChartOfAccounts["type"], ChartOfAccounts["class"], ChartOfAccounts["status"]])[] = [
  [1001, "Bank 1001", "Bank", "Asset", "Active"],
  [1002, "Bank 1002", "Bank", "Asset", "Active"],
  [1200, "Accounts Receivable", "Current Asset", "Asset", "Active"],
  [1300, "Prepayments", "Current Asset", "Asset", "Active"],
  [1320, "Employee Advances", "Current Asset", "Asset", "Active"],
  [1340, "Loans Receivable", "Current Asset", "Asset", "Active"],
  [1350, "Vendor Deposits", "Current Asset", "Asset", "Archived"],
  [1400, "Retail Inventory", "Inventory", "Asset", "Active"],
  [1500, "Rental Inventory Assets", "Fixed Asset", "Asset", "Active"],
  [1501, "Less-Accumulated Depreciation: Rental Inventory", "Fixed Asset", "Asset", "Active"],
  [1600, "Buildings", "Fixed Asset", "Asset", "Active"],
  [1601, "Less-Accumulated Depreciation: Buildings", "Fixed Asset", "Asset", "Active"],
  [1602, "Land", "Fixed Asset", "Asset", "Active"],
  [1603, "Building Improvements", "Fixed Asset", "Asset", "Active"],
  [1604, "Less-Accumulated Depreciation: Building Improvements", "Fixed Asset", "Asset", "Active"],
  [1610, "Tools, Machinery & Equipment", "Fixed Asset", "Asset", "Active"],
  [1611, "Less-Accumulated Depreciation: Tools, Machinery & Equipment", "Fixed Asset", "Asset", "Active"],
  [1620, "Computer & Office Equipment", "Fixed Asset", "Asset", "Active"],
  [1621, "Less-Accumulated Depreciation: Computer & Office Equipment", "Fixed Asset", "Asset", "Active"],
  [1700, "Vehicles", "Fixed Asset", "Asset", "Active"],
  [1701, "Less-Accumulated Depreciation: Vehicles", "Fixed Asset", "Asset", "Active"],
  [1998, "Gain/Loss On Asset Disposal", "Fixed Asset", "Asset", "Active"],
  [1999, "Fixed Asset Clearing", "Fixed Asset", "Asset", "Active"],
  [2000, "Accounts Payable", "Current Liability", "Liability", "Active"],
  [2060, "Gift Card Liability", "Current Liability", "Liability", "Archived"],
  [2100, "Bank 2100", "Bank", "Asset", "Active"],
  [2101, "Bank 2101", "Bank", "Asset", "Active"],
  [2102, "Bank 2102", "Bank", "Asset", "Archived"],
  [2103, "Bank 2103", "Bank", "Asset", "Archived"],
  [2104, "Bank 2104", "Bank", "Asset", "Archived"],
  [2105, "Bank 2105", "Bank", "Asset", "Archived"],
  [2106, "Bank 2106", "Bank", "Asset", "Archived"],
  [2107, "Bank 2107", "Bank", "Asset", "Archived"],
  [2108, "Bank 2108", "Bank", "Asset", "Archived"],
  [2109, "Bank 2109", "Bank", "Asset", "Archived"],
  [2110, "Bank 2110", "Bank", "Asset", "Archived"],
  [2160, "Payroll Wages Payable", "Current Liability", "Liability", "Archived"],
  [2170, "Federal Payroll Liability", "Current Liability", "Liability", "Archived"],
  [2180, "Other Payroll Liability", "Current Liability", "Liability", "Archived"],
  [2190, "State Payroll Liability", "Current Liability", "Liability", "Archived"],
  [2195, "Bank 2195", "Bank", "Asset", "Archived"],
  [2196, "Bank 2196", "Bank", "Asset", "Archived"],
  [2197, "Bank 2197", "Bank", "Asset", "Archived"],
  [2198, "Bank 2198", "Bank", "Asset", "Archived"],
  [2199, "Bank 2199", "Bank", "Asset", "Archived"],
  [2200, "Sales Tax", "Current Liability", "Liability", "Active"],
  [2210, "Bottled Water Tax", "Current Liability", "Liability", "Active"],
  [2300, "Unpaid Expense Claims", "Current Liability", "Liability", "Active"],
  [2400, "Line of Credit", "Current Liability", "Liability", "Active"],
  [2500, "Suspense", "Current Liability", "Liability", "Active"],
  [2510, "Inventory Adjustment Clearing", "Current Liability", "Liability", "Active"],
  [2550, "Historical Adjustment", "Current Liability", "Liability", "Active"],
  [2600, "Rounding", "Current Liability", "Liability", "Active"],
  [2650, "Tracking Transfers", "Current Liability", "Liability", "Active"],
  [2700, "Non-Current Liabilities", "Non-current Liability", "Liability", "Active"],
  [2800, "PSA Liability Clearing", "Current Liability", "Liability", "Active"],
  [2801, "PSA: 2801", "Current Liability", "Liability", "Active"],
  [2802, "PSA: 2802", "Current Liability", "Liability", "Active"],
  [2803, "PSA: 2803", "Current Liability", "Liability", "Active"],
  [2899, "Misc Liability", "Current Liability", "Liability", "Active"],
  [2900, "Pass Through: Liability Clearing", "Current Liability", "Liability", "Active"],
  [2901, "Pass Through: 2901", "Current Liability", "Liability", "Active"],
  [3000, "Member Equity / Opening Balance", "Equity", "Equity", "Active"],
  [3100, "Member Equity / Retained Earnings", "Equity", "Equity", "Active"],
  [3110, "Owner's Capital: Owner's Investment", "Equity", "Equity", "Archived"],
  [3130, "Owner's Capital: Owner's Billable Time", "Equity", "Equity", "Archived"],
  [3200, "Member Distributions", "Equity", "Equity", "Active"],
  [4000, "Rental Income", "Sales", "Revenue", "Active"],
  [4100, "Service Income", "Sales", "Revenue", "Active"],
  [4110, "Delivery Surcharges", "Sales", "Revenue", "Active"],
  [4120, "Contract Labor Income", "Sales", "Revenue", "Active"],
  [4130, "PSA Income", "Revenue", "Revenue", "Active"],
  [4140, "Pass Through Income", "Revenue", "Revenue", "Active"],
  [4150, "Shipping & Handling Income", "Revenue", "Revenue", "Active"],
  [4200, "Retail Sales Income", "Sales", "Revenue", "Active"],
  [4210, "Replacement Sales Income", "Sales", "Revenue", "Active"],
  [4300, "Discounts Received", "Revenue", "Revenue", "Active"],
  [4400, "Markup on Reimbursable Expenses", "Revenue", "Revenue", "Active"],
  [4600, "Cash Discrepancies", "Revenue", "Revenue", "Active"],
  [4700, "Transaction Fee Income", "Revenue", "Revenue", "Active"],
  [4800, "Other Income", "Other Income", "Revenue", "Active"],
  [4810, "Cashback Income", "Other Income", "Revenue", "Active"],
  [4815, "Rewards", "Other Income", "Revenue", "Active"],
  [4820, "Interest Income", "Other Income", "Revenue", "Active"],
  [4830, "Vendor Refunds", "Other Income", "Revenue", "Active"],
  [4840, "Sales Tax Discount Income", "Other Income", "Revenue", "Active"],
  [5000, "Cost of Goods Sold: Retail Inventory", "Direct Costs", "Expense", "Active"],
  [5001, "Cost of Goods Sold: Purchase Discounts", "Direct Costs", "Expense", "Active"],
  [5100, "Cost of Goods Sold: Subrentals", "Direct Costs", "Expense", "Active"],
  [5150, "Cost of Goods Sold: Data Service", "Direct Costs", "Expense", "Active"],
  [5200, "Cost of Goods Sold: Subcontractors, Sales Commissions", "Direct Costs", "Expense", "Active"],
  [5300, "Cost of Goods Sold: Shipping ( Rentals & Sales Only )", "Direct Costs", "Expense", "Active"],
  [5400, "Cost of Goods Sold: Job Costs", "Direct Costs", "Expense", "Active"],
  [5500, "Cost of Goods Sold: Merchant Fees", "Direct Costs", "Expense", "Active"],
  [5600, "Cost of Goods Sold: Packaging", "Direct Costs", "Expense", "Active"],
  [5700, "Cost of Goods Sold: Inventory Shrink", "Direct Costs", "Expense", "Active"],
  [6000, "General Operating Expenses", "Expense", "Expense", "Active"],
  [6001, "Professional Fees", "Overhead", "Expense", "Active"],
  [6002, "Business License & Fees", "Overhead", "Expense", "Active"],
  [6003, "Dues, Subscriptions, Software", "Overhead", "Expense", "Active"],
  [6004, "Insurance", "Overhead", "Expense", "Active"],
  [6005, "Meals & Entertainment: Team Meals", "Expense", "Expense", "Active"],
  [6006, "Meals & Entertainment: Company Parties", "Expense", "Expense", "Active"],
  [6007, "Bank Fees", "Expense", "Expense", "Active"],
  [6008, "Shipping", "Expense", "Expense", "Active"],
  [6009, "Interest Paid", "Overhead", "Expense", "Active"],
  [6010, "Travel & Transportation", "Expense", "Expense", "Active"],
  [6011, "Political Expenditures & Lobbying", "Overhead", "Expense", "Active"],
  [6012, "Taxes Paid", "Overhead", "Expense", "Active"],
  [6013, "Penalties Paid", "Expense", "Expense", "Active"],
  [6014, "Web Hosting", "Expense", "Expense", "Active"],
  [6100, "Advertising", "Expense", "Expense", "Active"],
  [6200, "Building: Maintenance & Repairs", "Overhead", "Expense", "Active"],
  [6201, "Building: Utilities", "Overhead", "Expense", "Active"],
  [6202, "Building: Property Tax", "Overhead", "Expense", "Active"],
  [6203, "Building: Fees", "Overhead", "Expense", "Active"],
  [6204, "Building: Improvements (Less Than 1K)", "Overhead", "Expense", "Active"],
  [6300, "Tools, Machinery & Equipment (Less Than 1K)", "Overhead", "Expense", "Active"],
  [6301, "Tools, Machinery & Equipment: Repairs & Maintenance", "Overhead", "Expense", "Active"],
  [6302, "Rented Tools, Machinery, Equipment", "Expense", "Expense", "Active"],
  [6303, "Rented Space", "Overhead", "Expense", "Active"],
  [6304, "Rented Space: Repairs & Maintenance", "Overhead", "Expense", "Active"],
  [6400, "Vehicle: Repairs & Maintenance", "Expense", "Expense", "Active"],
  [6401, "Vehicle: Registrations & Fees", "Overhead", "Expense", "Active"],
  [6402, "Vehicle: Fuel", "Expense", "Expense", "Active"],
  [6403, "Vehicle: Parking & Tolls", "Expense", "Expense", "Active"],
  [6404, "Vehicle: Tickets", "Expense", "Expense", "Active"],
  [6499, "Reimbursable Expense", "Expense", "Expense", "Archived"],
  [6500, "Rental Inventory (less than 1K)", "Expense", "Expense", "Active"],
  [6501, "Rental Inventory: Repairs & Maintenance", "Expense", "Expense", "Active"],
  [6600, "Wages", "Expense", "Expense", "Active"],
  [6720, "Payroll Tax Expense", "Expense", "Expense", "Archived"],
  [6722, "Mileage Reimbursement", "Expense", "Expense", "Archived"],
  [6900, "Bad Debt", "Expense", "Expense", "Active"],
  [7000, "Depreciation Expense", "Expense", "Expense", "Active"],
  [7001, "Section 179 Depreciation Expense", "Expense", "Expense", "Archived"],
  [7050, "Miscellaneous", "Expense", "Expense", "Archived"],
  [7150, "Other Expense", "Expense", "Expense", "Archived"],
  [8100, "Bank Revaluations", "Expense", "Expense", "Archived"],
  [8150, "Unrealized Currency Gains", "Expense", "Expense", "Archived"],
  [8200, "Realized Currency Gains", "Expense", "Expense", "Archived"],
];

/** Xero's own, by code (owner's tenant, 2026-12-28). */
const SYSTEM: readonly number[] = [1200, 2000, 2200, 2300, 2550, 2600, 2650, 3100, 8100, 8150, 8200];

type SeededAccount = AccountForUse & Pick<ChartOfAccounts, "class">;

/** What each account was set to when the setting began (core#177): today's lists, active expenses on payable, 6000 on receivable, 2800–2999 on both but 2899. */
const accounts: readonly SeededAccount[] = CHART.map(([code, name, type, cls, status]) => {
  const system = SYSTEM.includes(code);
  const inRange = initialSides(code).receivable && code !== 2899;
  const listed = [...COA_COST_CODES, ...COA_ASSET_CODES, ...COA_EXPENSED_ASSET_CODES].some((c) => c === code);
  return {
    code,
    name,
    type,
    class: cls,
    status,
    system_account: system ? "SYSTEM" : null,
    receivable: COA_REVENUE_CODES.some((c) => c === code) || inRange || code === 6000,
    payable: listed || inRange || (cls === "Expense" && status === "Active" && !system),
  };
});

const byCode = (code: number): SeededAccount => {
  const found = accounts.find((a) => a.code === code);
  if (!found) throw new Error(`no account ${code}`);
  return found;
};

const allowed = (side: "receivable" | "payable", use: AccountUse): number[] =>
  accounts.filter((a) => accountRefusal(a, side, use) === null).map((a) => a.code);

const sorted = (codes: readonly number[]): number[] => [...codes].sort((a, b) => a - b);

/** The pass-through and PSA range as seeded: 2899 is off. */
const RANGE = [2800, 2801, 2802, 2803, 2900, 2901];

Deno.test("COA_COST_CODES is exactly the chart's Direct Costs accounts", () => {
  assertEquals(accounts.filter((a) => a.type === "Direct Costs").map((a) => a.code), sorted(COA_COST_CODES));
});

Deno.test("receivable: every line type takes the revenue list, the range and 6000", () => {
  const expected = sorted([...new Set([...COA_REVENUE_CODES, ...RANGE, 6000])]);
  for (const type of DOC_LINE_ITEM_TYPES) assertEquals(allowed("receivable", type), expected, type);
});

Deno.test("payable: a Buy, a Subrent and a cost rule take exactly what the fixed lists allowed", () => {
  assertEquals(allowed("payable", "sale"), sorted([...COA_ASSET_CODES, ...COA_EXPENSED_ASSET_CODES]));
  assertEquals(allowed("payable", "rental"), sorted(COA_COST_CODES));
  assertEquals(allowed("payable", "cost_rule"), sorted(COA_COST_CODES));
});

Deno.test("payable: a charge or a replacement takes the active expense accounts, 1999 and the range", () => {
  const expenses = accounts.filter((a) => a.class === "Expense" && a.status === "Active").map((a) => a.code);
  for (const type of ["service", "replacement"] as const) {
    assertEquals(allowed("payable", type), sorted([1999, ...RANGE, ...expenses]), type);
  }
  // The accounts live bills already use for freight and fees (D1).
  for (const code of [6000, 6005, 6008, 6301, 6501]) assertEquals(accountRefusal(byCode(code), "payable", "service"), null);
});

Deno.test("every default the system fills in is allowed", () => {
  for (const type of DOC_LINE_ITEM_TYPES) {
    assertEquals(accountRefusal(byCode(DEFAULT_REVENUE_ACCOUNTS[type]), "receivable", type), null, type);
  }
  assertEquals(accountRefusal(byCode(DEFAULT_SALE_COA_COST), "payable", "cost_rule"), null);
});

Deno.test("bank and system accounts are refused with both settings on, and so is an archived one", () => {
  for (const account of accounts) {
    const on = { ...account, receivable: true, payable: true };
    const never = account.type === "Bank" || SYSTEM.includes(account.code) || account.status === "Archived";
    for (const side of ["receivable", "payable"] as const) {
      // `service` has no posting rule of its own, so only the bars and Inventory answer.
      const refused = accountRefusal(on, side, "service") !== null;
      assertEquals(refused, never || account.type === "Inventory", `${account.code} ${side}`);
    }
  }
});

Deno.test("an inventory account is payable only, and only on a product line", () => {
  const inventory = { ...byCode(1400), receivable: true, payable: true };
  assertEquals(accountRefusal(inventory, "payable", "sale"), null);
  assertStringIncludes(accountRefusal(inventory, "payable", "service") ?? "", "only a product line");
  assertStringIncludes(accountRefusal(inventory, "receivable", "sale") ?? "", "only purchases and bills");
  assertStringIncludes(accountSideBar(inventory, "receivable") ?? "", "only purchases and bills");
  assertEquals(accountSideBar(inventory, "payable"), null);
});

Deno.test("a setting or a system flag not yet stated refuses", () => {
  const { receivable: _r, payable: _p, ...unstated } = byCode(4000);
  assertStringIncludes(accountRefusal(unstated, "receivable", "rental") ?? "", "not switched on for orders");
  assertStringIncludes(accountRefusal(unstated, "payable", "service") ?? "", "not switched on for purchases");
  const { system_account: _s, ...unsynced } = byCode(4000);
  assertStringIncludes(accountRefusal(unsynced, "receivable", "rental") ?? "", "not been synced");
});

Deno.test("switching one side off refuses that side alone", () => {
  const account = { ...byCode(2900), receivable: false };
  assertEquals(accountRefusal(account, "receivable", "service"), "2900 Pass Through: Liability Clearing is not switched on for orders, invoices and credit notes");
  assertEquals(accountRefusal(account, "payable", "service"), null);
});

Deno.test("initialSides — on for 2800 to 2999, off outside", () => {
  for (const code of [2800, 2899, 2900, 2999]) assertEquals(initialSides(code), { receivable: true, payable: true }, `${code}`);
  for (const code of [2799, 3000, 4000, 5000]) assertEquals(initialSides(code), { receivable: false, payable: false }, `${code}`);
});

Deno.test("UpdateChartOfAccountsInput — takes either setting, refuses neither", () => {
  const base = { uid: "lUBcqiAJyIEmYle9EItW", version: 0 };
  assertEquals(UpdateChartOfAccountsInput.safeParse({ ...base, receivable: false }).success, true);
  assertEquals(UpdateChartOfAccountsInput.safeParse({ ...base, payable: true }).success, true);
  assertEquals(UpdateChartOfAccountsInput.safeParse(base).success, false);
  assertEquals(UpdateChartOfAccountsInput.safeParse({ uid: base.uid, payable: true }).success, false);
});
