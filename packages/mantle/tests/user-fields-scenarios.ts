/** Shared native user-field scenarios; node:assert also runs in the native harness. */
import assert from "node:assert/strict";
import type { Caller } from "../src/kernel/contracts.js";

const system: Caller = { kind: "system", reason: "attrs-seed" };
type Fields = Readonly<Record<string, string | number | readonly (string | number)[] | { readonly all: true }>>;
type MakeCaller = typeof import("../src/kernel/user-caller.js").userCaller;
type MakeHost = typeof import("../src/kernel/host-caller.js").hostCaller;
/** The same fixture generated with `gateway: { allValues: "lift-restrict" }` (#2188), and the same module instance's
 *  `hostCaller`. `app` may be the harness's only app when that one was generated so. */
export interface Lifted {
  readonly app: any;
  readonly pages?: Readonly<Record<string, Function>>;
  readonly makeHost: MakeHost;
}

const titles = (rows: { title: string }[]) => rows.map(r => r.title).sort();
const code = async (run: () => Promise<unknown>) =>
  run().then(
    () => "ok",
    (e: any) => e?.code ?? String(e),
  );

export async function verifyUserFields(
  app: any,
  db: any,
  makeCaller: MakeCaller,
  /** Paged View functions by name (`paged/views/<name>.ts`), when the harness loads them. */
  pages?: Readonly<Record<string, Function>>,
  lifted?: Lifted,
): Promise<number> {
  const sales = (id: string, values: Fields = {}, extra: Record<string, unknown> = {}): Caller =>
    makeCaller(
      { id, role: "sales", ...values, ...extra },
      {
        fields: { region: { type: "string", multiple: true }, tier: { type: "string", multiple: false } },
        adminRoles: extra.admin === false ? [] : ["sales"],
      },
    );
  let checks = 0;
  // plain JSON on purpose: postgres.js results are Array subclasses
  const is = (actual: unknown, expected: unknown, label: string) => {
    assert.deepEqual(JSON.parse(JSON.stringify(actual ?? null)), expected, label);
    checks++;
  };
  const view = (name: string, caller: Caller) => app.views[name](db, caller, {}) as Promise<{ title: string }[]>;
  const store = (caller: Caller) => app.store(db, caller);

  const orders = store(system).collection("orders"),
    notes = store(system).collection("notes");
  for (const [region, tier, title] of [
    ["TW", "gold", "A1"],
    ["TW", "silver", "A2"],
    ["JP", "gold", "B1"],
    ["US", "silver", "C1"],
  ] as const)
    await orders.insert({ region, tier, title });
  for (const [area, title] of [
    ["TW", "tw-note"],
    ["JP", "jp-note"],
    ["US", "us-note"],
  ] as const)
    await notes.insert({ area, title });

  is(
    titles(await view("regional-orders", sales("u1", { region: ["TW"] }))),
    ["A1", "A2"],
    "TW caller sees only TW rows",
  );
  is(
    await code(() => view("regional-orders", { ...sales("u1", { region: ["TW"] }) })),
    "AUTH_DENIED",
    "copied callers cannot bind restrict values",
  );
  is(
    titles(await view("regional-orders", sales("u1", { region: ["TW", "JP"] }))),
    ["A1", "A2", "B1"],
    "multi-valued [TW, JP] sees both",
  );
  is(
    titles(await view("regional-orders", sales("u1", { region: "JP" }))),
    ["B1"],
    "a scalar for a multi-valued attribute is a set of one",
  );
  // missing / empty / mistyped: refused in code before SQL, never everything
  is(await code(() => view("regional-orders", sales("u1"))), "AUTH_DENIED", "no attrs at all is refused");
  is(await code(() => view("regional-orders", sales("u1", { region: [] }))), "AUTH_DENIED", "an empty set is refused");
  is(
    await code(async () => view("regional-orders", sales("u1", { region: [5] as never }))),
    "USER_FIELD_INVALID",
    "a mistyped value is rejected before binding",
  );
  is(
    await code(async () => view("regional-orders", sales("u1", { region: true as never }))),
    "USER_FIELD_INVALID",
    "a boolean for a string set is rejected before binding",
  );
  is(
    await code(() => view("regional-orders", { kind: "anonymous" })),
    "UNAUTHENTICATED",
    "anonymous is refused by requires",
  );
  is(
    await code(() => view("regional-orders", sales("u1", { region: ["TW"] }, { role: "editor" }))),
    "AUTH_DENIED",
    "an undeclared role string is refused by requires",
  );
  is(
    titles(await view("regional-orders", sales("u1", { region: ["TW"] }, { role: "other,sales" }))),
    ["A1", "A2"],
    "roles[] decides ctx.admin when the host supplies it",
  );
  is(
    await code(() => view("regional-orders", sales("u1", { region: ["TW"] }, { role: "other" }))),
    "AUTH_DENIED",
    "roles[] wins over role",
  );
  // a hostile value is data, never SQL
  is(
    await view("regional-orders", sales("u1", { region: ["TW' OR '1'='1", 'x") --'] })),
    [],
    "an injection attempt matches nothing",
  );
  is(
    titles(await view("regional-orders", sales("u1", { region: ["TW", "TW", "TW"] }))),
    ["A1", "A2"],
    "duplicates in the set do not duplicate rows",
  );
  // single-valued
  is(
    titles(await view("tier-orders", sales("u1", { tier: "gold" }))),
    ["A1", "B1"],
    "single-valued attribute: equality",
  );
  is(await code(() => view("tier-orders", sales("u1"))), "AUTH_DENIED", "single-valued, missing: refused");
  is(
    await code(async () => view("tier-orders", sales("u1", { tier: ["gold"] }))),
    "USER_FIELD_INVALID",
    "single-valued, an array: refused",
  );
  // control: no attribute reference, nothing scoped
  is(titles(await view("all-orders", sales("u1"))), ["A1", "A2", "B1", "C1"], "an unscoped View is untouched");

  is(
    titles(await view("notes-list", sales("u1", { region: ["TW"] }))),
    ["tw-note"],
    "scoped Schema read through a View: TW",
  );
  is(
    titles(await view("notes-list", sales("u1", { region: ["TW", "JP"] }))),
    ["jp-note", "tw-note"],
    "scoped Schema read through a View: [TW, JP]",
  );
  is(
    await code(() => view("notes-list", sales("u1"))),
    "AUTH_DENIED",
    "scoped Schema read through a View: missing attribute is refused",
  );

  const list = async (caller: Caller) => titles((await store(caller).collection("notes").find({})).rows);
  is(await list(sales("u1", { region: ["TW"] })), ["tw-note"], "Store find: TW");
  is(await list(sales("u1", { region: ["TW", "JP"] })), ["jp-note", "tw-note"], "Store find: [TW, JP]");
  is(await code(() => list(sales("u1"))), "AUTH_DENIED", "Store find: missing attribute");
  is(await code(() => list(sales("u1", { region: [] }))), "AUTH_DENIED", "Store find: empty set");
  is(await list(system), ["jp-note", "tw-note", "us-note"], "Store find: a system caller bypasses attribute scope");
  const all = (await store(system).collection("notes").find({})).rows as {
    id: string;
    title: string;
    version: number;
  }[];
  const byTitle = Object.fromEntries(all.map(r => [r.title, r]));
  is(
    await store(sales("u1", { region: ["TW"] }))
      .collection("notes")
      .findById(byTitle["jp-note"]!.id),
    null,
    "Store findById outside the set is null",
  );
  is(
    (
      await store(sales("u1", { region: ["TW"] }))
        .collection("notes")
        .findById(byTitle["tw-note"]!.id)
    )?.title,
    "tw-note",
    "Store findById inside the set",
  );
  is(
    await store(sales("u1", { region: ["TW"] }))
      .collection("notes")
      .count(),
    1,
    "Store count is scoped",
  );
  is(Object.keys(all[0]!).includes("area"), true, "the field scope remains a native application column");

  // inserts: the value must be inside the caller's set
  const insert = (caller: Caller, values: object) =>
    code(() =>
      store(caller)
        .collection("notes")
        .insert(values as never),
    );
  is(await insert(sales("u1", { region: ["TW"] }), { area: "TW", title: "new-tw" }), "ok", "insert inside the set");
  is(
    await insert(sales("u1", { region: ["TW"] }), { area: "JP", title: "bad-jp" }),
    "AUTH_DENIED",
    "insert outside the set is refused",
  );
  is(
    await insert(sales("u1", { region: ["TW", "JP"] }), { area: "JP", title: "new-jp" }),
    "ok",
    "insert into the second value of a multi-valued set",
  );
  is(
    await insert(sales("u1"), { area: "TW", title: "bad-noattr" }),
    "AUTH_DENIED",
    "insert without the attribute is refused",
  );
  is(
    await insert(sales("u1", { region: [] }), { area: "TW", title: "bad-empty" }),
    "AUTH_DENIED",
    "insert with an empty set is refused",
  );
  is(await insert(sales("u1", { region: ["TW"] }), { title: "auto-tw" }), "ok", "a single scope value is auto-filled");
  is(
    await insert(sales("u1", { region: ["TW"] }), { area: null, title: "bad-null" }),
    "AUTH_DENIED",
    "insert of a null scope value is refused",
  );
  is(
    await insert({ kind: "anonymous" }, { area: "TW", title: "bad-anon" }),
    "UNAUTHENTICATED",
    "anonymous field-scoped insert is refused",
  );
  is(await insert(system, { area: "ZZ", title: "system-zz" }), "ok", "a system caller may write any value");
  is(
    (await store(system).collection("notes").find({})).rows.map((r: any) => r.title).sort(),
    ["auto-tw", "jp-note", "new-jp", "new-tw", "system-zz", "tw-note", "us-note"],
    "refused inserts wrote nothing",
  );

  // update and delete check the row first: a row outside the set is CONFLICT and untouched
  const tw = sales("u1", { region: ["TW"] });
  is(
    await code(() =>
      store(tw)
        .collection("notes")
        .update(byTitle["jp-note"]!.id, { title: "hijack" }, { lock: byTitle["jp-note"]!.version }),
    ),
    "CONFLICT",
    "update outside the set",
  );
  is(
    await code(() =>
      store(tw).collection("notes").delete(byTitle["jp-note"]!.id, { lock: byTitle["jp-note"]!.version }),
    ),
    "CONFLICT",
    "delete outside the set",
  );
  is(
    await code(() =>
      store(tw)
        .collection("notes")
        .update(byTitle["tw-note"]!.id, { title: "tw-note" }, { lock: byTitle["tw-note"]!.version }),
    ),
    "ok",
    "update inside the set",
  );
  is(
    await code(() =>
      store(tw)
        .collection("notes")
        .update(byTitle["tw-note"]!.id, { area: "JP" } as never, { lock: byTitle["tw-note"]!.version + 1 }),
    ),
    "INPUT_VALIDATION_FAILED",
    "the scope value cannot be moved by an update",
  );
  is(
    (await store(system).collection("notes").findById(byTitle["jp-note"]!.id))?.title,
    "jp-note",
    "the outside row is intact",
  );

  const a1 = (await store(system).collection("orders").find({})).rows as { id: string; title: string }[];
  const id = (title: string) => a1.find(r => r.title === title)!.id;
  const rename = (caller: Caller, title: string, to: string) =>
    app.procedures["rename-order"](db, caller, { id: id(title), title: to }).then(
      (r: any) => r.results,
      (e: any) => e.code ?? String(e),
    );
  is(
    await rename(sales("u1", { region: ["TW"] }), "B1", "stolen"),
    "CONFLICT",
    "a Procedure UPDATE outside the set changes nothing",
  );
  is(
    JSON.stringify(await rename(sales("u1", { region: ["TW"] }), "A1", "A1-renamed")).includes("A1-renamed"),
    true,
    "a Procedure UPDATE inside the set",
  );
  is(
    titles((await store(system).collection("orders").find({})).rows as { title: string }[]),
    ["A1-renamed", "A2", "B1", "C1"],
    "only the in-set order was renamed",
  );
  is(
    await rename(sales("u1", { region: ["TW"] }, { role: "editor" }), "A2", "x"),
    "AUTH_DENIED",
    "Procedure requires: undeclared role",
  );

  const odd = `q"u\\o,te{} 'x'`;
  await store(system).collection("orders").insert({ region: odd, tier: "gold", title: "W1" });
  is(
    titles(await view("regional-orders", sales("u1", { region: [odd, "TW"] }))),
    ["A1-renamed", "A2", "W1"],
    "a value with quotes, backslash, comma and braces matches exactly",
  );
  is(
    titles(await view("regional-orders", sales("u1", { region: ["TW"] }))),
    ["A1-renamed", "A2"],
    "and is not matched by its neighbours",
  );
  is(
    await code(async () => view("notes-list", { ...sales("u1", { region: ["TW"] }) })),
    "AUTH_DENIED",
    "copied authority fails closed",
  );
  is(
    await code(async () => view("notes-list", sales("u1", { region: ["TW"] }, { admin: false }))),
    "AUTH_DENIED",
    "a member holding sales does not gain the admin layer",
  );
  for (const value of ["NULL", "null", "  TW  ", "},{", "x".repeat(256), "界".repeat(85)]) {
    await store(system)
      .collection("orders")
      .insert({ region: value, tier: "encoding", title: "encoded:" + value });
    is(
      titles(await view("regional-orders", sales("u1", { region: [value] }))),
      ["encoded:" + value],
      "the array element round-trips exactly",
    );
  }
  for (const region of ["", "\uD800", "\0", "x".repeat(257), "界".repeat(86), Array(65).fill("TW")])
    is(
      await code(async () => view("regional-orders", sales("u1", { region } as never))),
      "USER_FIELD_INVALID",
      "invalid field values fail before binding",
    );
  is(
    titles(await view("regional-orders", sales("u1", { region: Array(64).fill("TW") }))),
    ["A1-renamed", "A2"],
    "64 elements accepted and deduplicated",
  );
  const everyRegion = sales("all", { region: { all: true } });
  is((await list(everyRegion)).length, 7, "{ all: true } reads every partition through the Store");
  is((await view("notes-list", everyRegion)).length, 7, "and through a View");
  is(
    (await store(everyRegion).collection("notes").findById(byTitle["jp-note"]!.id))?.title,
    "jp-note",
    "findById reaches another partition",
  );
  is(await code(() => view("regional-orders", everyRegion)), "AUTH_DENIED", "a restrict term refuses { all: true }");
  is(
    await code(() =>
      store({ ...everyRegion })
        .collection("notes")
        .count(),
    ),
    "AUTH_DENIED",
    "copying cannot preserve { all: true }",
  );
  is(
    await insert(everyRegion, { title: "no-area" }),
    "INPUT_VALIDATION_FAILED",
    "{ all: true } must name the partition it writes",
  );
  is(await insert(everyRegion, { area: "JP", title: "all-jp" }), "ok", "an explicit partition is written");
  is(
    await code(() =>
      store(everyRegion)
        .collection("notes")
        .update(byTitle["jp-note"]!.id, { area: "TW" } as never, { lock: byTitle["jp-note"]!.version }),
    ),
    "INPUT_VALIDATION_FAILED",
    "even { all: true } cannot SET the partition",
  );
  await verifyRestrictOr(app, db, makeCaller, is, pages, lifted);
  return checks;
}

/** OR between restrict terms (ADR-0046, #2105): a document is visible to its creator or to an owner of its organization. */
async function verifyRestrictOr(
  app: any,
  db: any,
  makeCaller: MakeCaller,
  is: (actual: unknown, expected: unknown, label: string) => void,
  pages?: Readonly<Record<string, Function>>,
  lifted?: Lifted,
): Promise<void> {
  const fields = {
    ownerOrgIds: { type: "string", multiple: true },
    orgIds: { type: "string", multiple: true },
  } as const;
  const as = (id: string, values: Fields = {}): Caller => makeCaller({ id, ...values }, { fields });
  const docs = (caller: Caller) => app.store(db, caller).collection("documents");
  // c1 creates d1 (org o1) and d2 (o2); x creates d3 (o1) and d4 (o3).
  for (const [author, org, title] of [
    ["c1", "o1", "d1"],
    ["c1", "o2", "d2"],
    ["x", "o1", "d3"],
    ["x", "o3", "d4"],
  ] as const)
    await docs(as(author)).insert({ org, title });
  const ids = Object.fromEntries(
    ((await docs(system).find({})).rows as { id: string; title: string }[]).map(r => [r.title, r.id]),
  );
  const callers: [string, Caller, string[]][] = [
    ["creator only", as("c1", { ownerOrgIds: [] }), ["d1", "d2"]],
    ["owner only", as("o", { ownerOrgIds: ["o1"] }), ["d1", "d3"]],
    ["creator and owner", as("c1", { ownerOrgIds: ["o3"] }), ["d1", "d2", "d4"]],
    ["neither", as("n", { ownerOrgIds: ["o9"] }), []],
    ["neither, empty set", as("n", { ownerOrgIds: [] }), []],
    ["creator, field missing", as("c1"), ["d1", "d2"]],
  ];
  const view = (name: string, caller: Caller, input: object = {}) =>
    app.views[name](db, caller, input) as Promise<{ title: string }[]>;
  for (const [who, caller, expected] of callers) {
    is(titles(await view("my-docs", caller)), expected, `OR restrict list: ${who}`);
    for (const title of ["d1", "d3", "d4"])
      is(
        titles(await view("my-doc", caller, { id: ids[title] })),
        expected.includes(title) ? [title] : [],
        `OR restrict single read of ${title}: ${who}`,
      );
    if (pages?.["my-docs"]) {
      const got: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await pages["my-docs"](db, caller, {}, { limit: 1, cursor });
        got.push(...page.rows.map((r: { title: string }) => r.title));
        cursor = page.nextCursor;
      } while (cursor && got.length < 10);
      is(got, expected, `OR restrict paged read: ${who}`);
    }
  }
  // AND binds tighter than OR: (member AND creator) OR owner.
  is(
    titles(await view("member-docs", as("c1", { orgIds: ["o1"], ownerOrgIds: [] }))),
    ["d1"],
    "precedence: a creator who is a member of only o1",
  );
  is(
    titles(await view("member-docs", as("c1", { orgIds: [], ownerOrgIds: ["o3"] }))),
    ["d4"],
    "precedence: an owner who is a member of nothing",
  );
  const allOwners = as("staff", { ownerOrgIds: { all: true } });
  is(await code(() => view("my-docs", allOwners)), "AUTH_DENIED", "{ all: true } in an OR-clause is refused");
  if (lifted) await verifyLiftRestrict(app, db, lifted, makeCaller, is, ids);
  is(await code(() => view("my-docs", { kind: "anonymous" })), "UNAUTHENTICATED", "an anonymous caller is refused");
  // Writes carry the same clause: a caller neither creator nor owner changes nothing.
  const rename = (caller: Caller, title: string, to: string) =>
    code(() => app.procedures["rename-doc"](db, caller, { id: ids[title], title: to }));
  const remove = (caller: Caller, title: string) =>
    code(() => app.procedures["delete-doc"](db, caller, { id: ids[title] }));
  is(await rename(as("n", { ownerOrgIds: ["o9"] }), "d1", "stolen"), "CONFLICT", "update: neither");
  is(await rename(as("n", { ownerOrgIds: [] }), "d1", "stolen"), "CONFLICT", "update: neither, empty set");
  is(await rename(as("c1", { ownerOrgIds: [] }), "d1", "d1"), "ok", "update: creator only");
  is(await rename(as("o", { ownerOrgIds: ["o1"] }), "d3", "d3"), "ok", "update: owner only");
  is(await rename(as("c1", { ownerOrgIds: ["o3"] }), "d4", "d4"), "ok", "update: creator and owner, as owner");
  is(await rename(allOwners, "d1", "stolen"), "AUTH_DENIED", "update: { all: true }");
  is(await remove(as("n", { ownerOrgIds: ["o9"] }), "d2"), "CONFLICT", "delete: neither");
  is(await remove(as("o", { ownerOrgIds: ["o1"] }), "d2"), "CONFLICT", "delete: an owner of another organization");
  is(await remove(as("o", { ownerOrgIds: ["o1"] }), "d3"), "ok", "delete: owner only");
  is(await remove(as("c1", { ownerOrgIds: [] }), "d2"), "ok", "delete: creator only");
  is(titles((await docs(system).find({})).rows), ["d1", "d4"], "refused writes changed nothing");
}

/**
 * A gateway's `allValues: "lift-restrict"` (ADR-0046 amendment, #2188): on output generated with it, a host caller's
 * `{ all: true }` satisfies a restrict's `IN auth.user` terms on that field, on reads, paged reads (as Admin's export
 * reads) and Procedure writes. Without the runtime option, for any caller but a host, or on output generated without the
 * declaration, `{ all: true }` is refused as before; other fields of a clause keep their rules.
 */
async function verifyLiftRestrict(
  plain: any,
  db: any,
  { app, pages, makeHost }: Lifted,
  makeCaller: MakeCaller,
  is: (actual: unknown, expected: unknown, label: string) => void,
  ids: Readonly<Record<string, string>>,
): Promise<void> {
  const fields = {
    tier: { type: "string", multiple: false },
    ownerOrgIds: { type: "string", multiple: true },
    orgIds: { type: "string", multiple: true },
  } as const;
  const host = (user: Fields, lift = true, layer: "member" | "admin" = "member"): Caller =>
    makeHost(
      {
        v: 1,
        tenant: "example",
        layer,
        user: { id: "staff", ...user },
        authenticatedAs: "fresh",
        credential: "session",
        requestId: "lift",
        ...(layer === "admin" ? { target: "view:my-docs", targetHash: "pinned" } : {}),
      },
      { tenant: "example", fields, ...(lift ? { allValues: "lift-restrict" as const } : {}) },
    );
  const view = (name: string, caller: Caller, input: object = {}, from = app) =>
    from.views[name](db, caller, input) as Promise<{ title: string }[]>;
  const all = ["d1", "d2", "d3", "d4"];
  const every = host({ ownerOrgIds: { all: true } });
  is(titles(await view("my-docs", every)), all, "lift: an OR-clause term reads every row");
  is(titles(await view("my-doc", every, { id: ids.d3 })), ["d3"], "lift: a single read of another author's row");
  is(
    titles(await view("my-docs", host({ ownerOrgIds: { all: true } }, true, "admin"))),
    all,
    "lift: an admin-layer host, the caller Admin's routes resolve",
  );
  if (pages?.["my-docs"]) {
    const page = await pages["my-docs"](db, host({ ownerOrgIds: { all: true } }, true, "admin"), {}, { limit: 10 });
    is(titles(page.rows), all, "lift: a paged read, as Admin's export reads");
  }
  is(
    await code(() => view("my-docs", host({ ownerOrgIds: { all: true } }, false))),
    "AUTH_DENIED",
    "lift: off by default, the same host is refused",
  );
  is(
    await code(() => view("my-docs", makeCaller({ id: "staff", ownerOrgIds: { all: true } }, { fields }))),
    "AUTH_DENIED",
    "lift: an application caller is refused on lifted output",
  );
  is(
    await code(() =>
      view("my-docs", makeCaller({ id: "staff", ownerOrgIds: { all: true } }, { fields, credential: "oauth" })),
    ),
    "AUTH_DENIED",
    "lift: an app credential is refused on lifted output",
  );
  if (plain !== app)
    is(
      await code(() => view("my-docs", every, {}, plain)),
      "AUTH_DENIED",
      "lift: output generated without the declaration has nothing to lift",
    );
  // Field by field. `member-docs` is (orgIds OR ownerOrgIds) AND (uid OR ownerOrgIds): a lifted term makes its clause
  // true; a forwarded field keeps its values; an `= auth.uid()` term is never lifted; an unforwarded field is 412.
  is(
    titles(await view("member-docs", host({ ownerOrgIds: { all: true }, orgIds: [] }))),
    all,
    "lift: a field in every clause reads every row",
  );
  is(
    titles(await view("member-docs", host({ orgIds: { all: true }, ownerOrgIds: ["o3"] }))),
    ["d4"],
    "lift: a mixed OR-clause with one field lifted; the other clause keeps its uid and values",
  );
  is(await code(() => view("member-docs", host({}))), "HOST_CONTRACT", "lift: neither field forwarded is 412");
  is(
    await code(() => view("member-docs", host({ ownerOrgIds: { all: true } }))),
    "HOST_CONTRACT",
    "lift: an unforwarded field of the same clause is still 412",
  );
  // A single-term restrict, and Procedure writes.
  is(
    (await view("tier-orders", host({ tier: { all: true } }))).length,
    (await view("all-orders", system)).length,
    "lift: a single-term restrict reads every row",
  );
  is(
    await code(() => app.procedures["rename-doc"](db, every, { id: ids.d3, title: "d3" })),
    "ok",
    "lift: a Procedure UPDATE reaches another author's row",
  );
  is(
    await code(() =>
      app.procedures["rename-doc"](db, host({ ownerOrgIds: { all: true } }, false), { id: ids.d3, title: "d3" }),
    ),
    "AUTH_DENIED",
    "lift: a Procedure write without the option is refused",
  );
  // DELETE: another author's row in an organization the host forwarded no value for.
  await app
    .store(db, makeCaller({ id: "x" }, { fields }))
    .collection("documents")
    .insert({ org: "o9", title: "d5" });
  const d5 = (
    (await app.store(db, system).collection("documents").find({})).rows as { id: string; title: string }[]
  ).find(r => r.title === "d5")!.id;
  const remove = (caller: Caller) => code(() => app.procedures["delete-doc"](db, caller, { id: d5 }));
  is(await remove(host({ ownerOrgIds: { all: true } }, false)), "AUTH_DENIED", "lift: DELETE without the option");
  is(
    await remove(makeCaller({ id: "staff", ownerOrgIds: { all: true } }, { fields })),
    "AUTH_DENIED",
    "lift: DELETE by an application caller",
  );
  is(await remove(every), "ok", "lift: a Procedure DELETE reaches another author's row");
  is(titles(await view("my-docs", every)), all, "lift: the lifted DELETE removed that row only");
}
