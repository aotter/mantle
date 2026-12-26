// Club events acceptance: only listed members sign up; officers create events in Admin, members register/cancel their own seats over REST and MCP.
import assert from "node:assert/strict";
import { smoke } from "./smoke-kit.mjs";

await smoke(async ({ call, mcp, signIn, sql, owner, step, logs }) => {
  const page = await call("GET", "/sign-in");
  assert.equal(page.status, 200);
  assert.ok(page.body.includes("/api/auth/email-otp/send-verification-otp"));
  assert.equal((await call("POST", "/api/registrations", { body: { eventId: "x" } })).status, 401);
  assert.equal((await call("GET", "/api/views/events")).status, 401);
  step("anonymous: register and the event list are 401");

  const admin = await signIn(owner);
  assert.equal((await call("GET", "/admin/api/me", { cookie: admin })).body.role.split(",")[0], "admin");
  step("ADMIN_EMAIL signs in although the members list is empty, and becomes the officer (admin)");

  // A verified email that is not on the list: the code is sent, but creating the account is refused.
  const stranger = "stranger@example.test", ip = "198.51.100.7", logStart = logs().length;
  assert.equal((await call("POST", "/api/auth/email-otp/send-verification-otp", { body: { email: stranger, type: "sign-in" }, ip })).status, 200);
  let code;
  for (let i = 0; i < 40 && !code; i++) {
    code = /stranger@example\.test: one-time code is (\d{6})/.exec(logs().slice(logStart))?.[1];
    if (!code) await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(code, "no one-time code for the stranger");
  const refused = await call("POST", "/api/auth/sign-in/email-otp", { body: { email: stranger, otp: code }, ip });
  assert.equal(refused.status, 403, JSON.stringify(refused.body));
  assert.equal(refused.headers.getSetCookie().length, 0);
  assert.equal((await sql(`SELECT count(*) AS n FROM user WHERE email = '${stranger}'`))[0].n, 0);
  step("an email not on the members list cannot sign up: 403, no session cookie, no user row");

  for (const name of ["alice", "bob", "carol", "dave", "erin", "frank"]) {
    const added = await call("POST", "/admin/api/operations/add-member", { cookie: admin, body: { email: `${name}@example.test`, name } });
    assert.equal(added.status, 200, JSON.stringify(added.body));
  }
  const mixed = await call("POST", "/admin/api/operations/add-member", { cookie: admin, body: { email: "Grace@example.test" } });
  assert.equal(mixed.status, 200, JSON.stringify(mixed.body));
  assert.equal((await sql("SELECT email FROM members WHERE email = 'grace@example.test'")).length, 1);
  step("the officer adds members through the add-member operation in Admin (a mixed-case email is stored lowercased)");
  const create = async (title, seats, closed = false) => {
    const created = await call("POST", "/admin/api/operations/create-event", { cookie: admin, body: { title, startsAt: "2026-11-01T10:00:00Z", capacity: seats } });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    if (!closed) return;
    // Closing is an ordinary Admin edit: operational collections are editable, only creation needs a Procedure.
    const id = created.body.output.results[0][0].id;
    const { version } = (await call("GET", `/admin/api/entries/${id}?collection=events`, { cookie: admin })).body.entry;
    assert.equal((await call("PATCH", `/admin/api/entries/${id}?collection=events`, { cookie: admin, body: { data: { closed: true }, expectedVersion: version } })).status, 200);
  };
  const unavailable = await mcp("/mcp/admin", admin, "create_event", { title: "No seats offered yet", startsAt: "2026-11-01T10:00:00Z", capacity: 0 });
  assert.equal(unavailable.body.result?.isError, undefined, JSON.stringify(unavailable.body));
  const empty = (await sql("SELECT id, capacity, seats_taken FROM events WHERE title = 'No seats offered yet'"))[0];
  assert.equal(empty.capacity, 0);
  assert.equal(empty.seats_taken, 0);
  for (const capacity of [2, 0]) {
    const { version } = (await call("GET", `/admin/api/entries/${empty.id}?collection=events`, { cookie: admin })).body.entry;
    assert.equal((await call("PATCH", `/admin/api/entries/${empty.id}?collection=events`, { cookie: admin, body: { data: { capacity }, expectedVersion: version } })).status, 200);
  }
  const negative = await mcp("/mcp/admin", admin, "create_event", { title: "Invalid capacity", startsAt: "2026-11-01T10:00:00Z", capacity: -1 });
  assert.equal(negative.body.result.isError, true, JSON.stringify(negative.body));
  assert.equal((await sql("SELECT count(*) AS n FROM events WHERE title = 'Invalid capacity'"))[0].n, 0);
  step("zero-capacity events can be created through admin MCP and edited through Admin; negative capacity is refused without a row");
  await create("Hike", 3);
  await create("Workshop", 1);
  await create("Members' dinner", 10, true);
  step("an officer creates events through the create-event operation and closes one with an ordinary edit");

  const alice = await signIn("alice@example.test");
  const events = async cookie => Object.fromEntries((await call("GET", "/api/views/events", { cookie })).body.rows.map(e => [e.title, e]));
  const { Hike: hike, Workshop: workshop, "Members' dinner": dinner } = await events(alice);
  const seatsOf = async id => (await sql(`SELECT capacity - seats_taken AS seats_left FROM events WHERE id = '${id}'`))[0].seats_left;
  const mine = async cookie => (await call("GET", "/api/views/my-registrations", { cookie })).body.rows;

  const registered = await call("POST", "/api/registrations", { cookie: alice, body: { eventId: hike.id } });
  assert.equal(registered.status, 200, JSON.stringify(registered.body));
  assert.equal(await seatsOf(hike.id), 2);
  assert.deepEqual((await mine(alice)).map(r => r.title), ["Hike"]);
  step("a member registers: the insert and seats_left 3 -> 2 run in one program");

  const twice = await call("POST", "/api/registrations", { cookie: alice, body: { eventId: hike.id } });
  assert.equal(twice.status, 409, JSON.stringify(twice.body));
  assert.equal(await seatsOf(hike.id), 2);
  step("registering twice is 409 (uniqueIndexes [eventId, member]) and takes no seat");

  assert.equal((await call("POST", "/api/registrations", { cookie: alice, body: { eventId: dinner.id } })).status, 409);
  assert.equal((await call("POST", "/api/registrations", { cookie: alice, body: { eventId: "no-such-event" } })).status, 404);
  step("the register handler checks first: a closed event is 409, a missing one 404");

  const bob = await signIn("bob@example.test");
  const [aliceHike] = await mine(alice);
  assert.deepEqual(await mine(bob), []);
  const foreign = await call("POST", "/api/registrations/cancel", { cookie: bob, body: { id: aliceHike.id } });
  assert.equal(foreign.status, 409, JSON.stringify(foreign.body));
  assert.equal((await sql(`SELECT count(*) AS n FROM registrations WHERE id = '${aliceHike.id}'`))[0].n, 1);
  assert.equal(await seatsOf(hike.id), 2);
  step("another member neither sees nor cancels it: cancel is 409, the row and seats_left are unchanged (author_id = auth.uid())");

  const racers = [];
  for (const name of ["carol", "dave", "erin", "frank"]) racers.push(await signIn(`${name}@example.test`));
  const race = await Promise.all(racers.map(cookie => call("POST", "/api/registrations", { cookie, body: { eventId: workshop.id } })));
  assert.deepEqual(race.map(r => r.status).sort(), [200, 409, 409, 409], JSON.stringify(race.map(r => r.body)));
  assert.equal(await seatsOf(workshop.id), 0);
  assert.equal((await sql(`SELECT count(*) AS n FROM registrations WHERE eventId = '${workshop.id}'`))[0].n, 1);
  step("four members race for the last seat: exactly one wins, seats_left is 0, the losers' inserts rolled back");

  const cancelled = await call("POST", "/api/registrations/cancel", { cookie: alice, body: { id: aliceHike.id } });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(await seatsOf(hike.id), 3);
  assert.deepEqual(await mine(alice), []);
  step("the member cancels their own registration and the seat returns (2 -> 3)");

  assert.ok((await mcp("/mcp", bob)).body.result.tools.some(t => t.name === "register"));
  const viaAi = await mcp("/mcp", bob, "register", { eventId: hike.id });
  assert.equal(viaAi.body.result?.isError, undefined, JSON.stringify(viaAi.body));
  assert.equal(await seatsOf(hike.id), 2);
  assert.deepEqual((await mine(bob)).map(r => r.title), ["Hike"]);
  step("the member's AI registers through the public MCP tool `register`");

  const all = await call("GET", "/admin/api/entries?collection=registrations", { cookie: admin });
  assert.equal(all.status, 200, JSON.stringify(all.body));
  assert.deepEqual(all.body.items.map(r => r.data.eventId).sort(), [hike.id, workshop.id].sort());
  assert.equal((await call("GET", "/admin/api/entries?collection=registrations", { cookie: bob })).status, 403);
  assert.equal((await call("GET", "/admin/api/me", { cookie: bob })).status, 403);
  assert.ok(all.body.items.every(r => r.data.memberName && r.data.memberName !== r.data.member), JSON.stringify(all.body.items));
  const roster = await call("GET", "/admin/api/views/event-roster", { cookie: admin });
  assert.equal(roster.status, 200, JSON.stringify(roster.body));
  const attendees = row => (typeof row.attendees === "string" ? JSON.parse(row.attendees) : row.attendees).map(a => a.memberName).sort();
  for (const row of roster.body.rows) assert.equal(attendees(row).length, row.seatsTaken, JSON.stringify(row));
  assert.ok(roster.body.rows.some(row => attendees(row).length > 0), JSON.stringify(roster.body.rows));
  assert.equal((await call("GET", "/admin/api/views/event-roster", { cookie: bob })).status, 403);
  step("officers see every member's registrations, with names, through Admin's API; and every event with its attendees as one JSON array (event-roster); a member gets 403 on Admin");

  const entry = async id => (await call("GET", `/admin/api/entries/${id}?collection=events`, { cookie: admin })).body.entry;
  const before = await seatsOf(hike.id), read = await entry(hike.id);
  // The console saves whole records: an edit that echoes seats_taken (or tries to change it) only changes the other fields.
  const edited = await call("PATCH", `/admin/api/entries/${hike.id}?collection=events`, { cookie: admin, body: { data: { ...read.data, title: "Hike (rescheduled)", seats_taken: 0 }, expectedVersion: read.version } });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.equal((await entry(hike.id)).data.title, "Hike (rescheduled)");
  assert.equal(await seatsOf(hike.id), before);
  const shrunk = await call("PATCH", `/admin/api/entries/${hike.id}?collection=events`, { cookie: admin, body: { data: { capacity: 0 }, expectedVersion: (await entry(hike.id)).version } });
  assert.equal(shrunk.status, 409, JSON.stringify(shrunk.body));
  assert.equal(await seatsOf(hike.id), before);
  step("officers edit an event with the whole record; the server-maintained seats_taken is ignored, and capacity below the seats taken is 409");

  await create("Talk", 1);
  const { Talk: talk } = await events(alice);
  const carol = racers[0], register = (cookie, body) => call("POST", "/api/registrations", { cookie, body: { eventId: talk.id, ...body } });
  const cancel = (cookie, id) => call("POST", "/api/registrations/cancel", { cookie, body: { id } });
  const place = async cookie => (await mine(cookie)).find(r => r.eventId === talk.id);
  assert.equal((await register(alice)).status, 200);
  assert.equal((await register(bob)).status, 409);
  for (const cookie of [bob, carol]) assert.equal((await register(cookie, { waitlist: true })).status, 200);
  assert.equal(await seatsOf(talk.id), 0);
  assert.equal(!!(await place(bob)).waitlisted, true);
  step("a full event is 409, unless the member asks for the waiting list: then a place that takes no seat");

  const seat = await place(alice), bobPlace = await place(bob), carolPlace = await place(carol);
  assert.equal((await cancel(carol, seat.id)).status, 409);
  assert.equal(!!(await place(bob)).waitlisted, true);
  assert.equal((await place(alice)).id, seat.id);
  step("another member cancelling the seat is still 409 and nobody is promoted: the whole program rolled back");

  assert.equal((await cancel(alice, seat.id)).status, 200);
  assert.equal(!!(await place(bob)).waitlisted, false);
  assert.equal(!!(await place(carol)).waitlisted, true);
  assert.equal(await seatsOf(talk.id), 0);
  step("cancelling a seat promotes the earliest waiter; the seat passes on and seats_left stays 0");

  assert.equal((await cancel(carol, carolPlace.id)).status, 200);
  assert.equal(await seatsOf(talk.id), 0);
  assert.equal((await cancel(bob, bobPlace.id)).status, 200);
  assert.equal(await seatsOf(talk.id), 1);
  step("leaving the waiting list frees no seat; cancelling with nobody waiting returns the seat");
});
