# Club events

A club's event sign-up. Officers (the `admin` layer) create events with their seats in the Admin console; signed-in
members list events, register, and see and cancel only their own registrations, from a page or through their own AI
over MCP. Only members the officers listed in Admin can sign up. Officers see every registration in Admin. Seats never oversell, even when members race for the last one.

The Admin UI uses the built-in forms, operations and reports, configured through the manifest; no custom Admin entry
is needed. See [Purchasing](../purchasing/README.md) for a custom Admin page using typed hooks and shared components.

## Capabilities shown

- **Member-owned rows**: `restrict: { registrations: "author_id = auth.uid()" }` on the `my-registrations` View
  (`manifests/club-events.yaml`); `cancel-registration` pins the caller's row inline instead (see the waiting list). Registrations have no field `scope`, which would hide
  rows from officers too; Admin lists all of them.
- **No duplicates**: `uniqueIndexes: [[eventId, member]]`. Native `authorId` is not allowed in a unique index, so the
  `register` handler writes `member` from the verified caller (`src/handlers.ts`); a second registration is 409.
- **Capacity that never oversells**: creating and editing both allow zero capacity while no seats are taken.
  Officers edit `capacity`; `seats_taken` is a `readOnly` property, so Admin's
  generic edit never writes it, and `checks: ["seats_taken <= capacity"]` guards both. `register-write` inserts the
  registration and adds to `seats_taken` in one program, so a full event fails the check and the insert rolls back;
  `cancel-registration` returns the seat in the same program as the delete.
- **A `ref` handler that checks before writing**: `register` refuses a missing (404) or closed (409) event, then calls
  the internal SQL Procedure. Both the seat and waitlist writes recheck that the event is open in SQL. The database
  capacity check still arbitrates concurrent claims for the last seat.
- **Who registered**: the handler stores a `memberName` snapshot from Better Auth's `user` row, since `member` is an
  opaque id; Admin's registration list shows it.
- **Members-only sign-up**: officers list members' emails in the `members` Schema in Admin (unique, lower case by a
  Schema check; no View or Trigger exposes it). `src/signup.ts` replaces the shell's allow-all `allowSignUp` with a
  Store lookup as a system caller, so any other email gets 403 at sign-in and no account. To invite another officer
  through Admin, list their email in `members` first.
- **Email codes instead of passwords**: an email allowlist only means something when sign-in proves the address, so
  club-events keeps Better Auth's email OTP rather than the shell's email and password: its `src/auth.ts`,
  `src/service.ts`, `wrangler.jsonc` and `worker-configuration.d.ts` replace the shell's.
  `src/routes.ts` serves the email-code page from `src/sign-in.ts` at `/sign-in`.
  `ADMIN_EMAIL`'s first sign-in becomes the first officer. `mantle help cloudflare/sign-in-methods` has this recipe;
  replace the console sender in `src/auth.ts` with a real one before deploying.
- **An event with its attendees in one read**: the admin View `event-roster` returns each event with an `attendees`
  JSON array built by `json_group_array(json_set('{}', ...))` in a correlated subquery, so an event nobody joined has
  `[]`. PostgreSQL writes it with `jsonb_agg(jsonb_build_object(...))`; see `mantle help sql-patterns`.
- **A waiting list**: `register` with `waitlist: true` on a full event writes the member's own row with
  `waitlisted: true` (`waitlist-write`), which takes no seat. `cancel-registration` has no `restrict`, because
  promoting the earliest waiter changes another member's row; each statement pins the caller's row with
  `author_id = auth.uid()` inline, and the final own-row DELETE makes another member's id 409 and rolls back the rest.
  See `mantle help sql-patterns` ("Change another member's row").
- **Member MCP tool**: the `register-mcp` Trigger (`surface: public`) exposes `register` on `/mcp`, so the member's AI
  registers with the member's own sign-in.

## Combine with

- Need members to see only their own rows? Add a `restrict: { <schema>: "author_id = auth.uid()" }` like `my-registrations`.
- Need a stock, quota or budget that never goes negative? A `readOnly` counter, a Schema `checks`, and a relative
  `UPDATE ... SET n = n + 1` in the same Procedure as the write.
- Need invite-only sign-up? club-events' members allowlist + `src/signup.ts`.
- Need "one per member"? A handler-written column from `caller.subject` in `uniqueIndexes`.

## Run it

This runs the example by itself, to read and try. For your own app, run `mantle init` and take only the patterns you need into its manifests and `src/` (`mantle help examples`).

```sh
npx mantle init my-app
cp -R node_modules/@aotter/mantle/docs/examples/club-events/. my-app/   # run the example as is
cd my-app && pnpm install && pnpm generate && pnpm types && pnpm check
cp .dev.vars.example .dev.vars && pnpm db:init && pnpm dev
pnpm smoke
```

Members use `GET /api/views/events`, `GET /api/views/my-registrations`, `POST /api/registrations { eventId }` and
`POST /api/registrations/cancel { id }`. AGENT: build the member pages in `src/routes.ts` (the shell's Admin console is
for officers only).

## What `pnpm smoke` proves

Anonymous calls are 401. `ADMIN_EMAIL` signs in with an empty members list; an email not on the list gets a code but
its sign-in is 403 and creates no user row. The officer adds the members in Admin (a mixed-case email is refused), and
they sign in. An officer creates events in Admin. A member registers (seats 3 → 2); registering twice is 409
and takes no seat; a closed event is 409 and a missing one 404. Another member cannot see or cancel the registration
(cancel is 409; the row and seats stay). Four members race for a 1-seat event: exactly one succeeds, the rest are 409,
no seat is left and only one row exists. Cancelling returns the seat. A member registers through the MCP tool. On a full event, registering is 409 unless the
member asks for the waiting list; cancelling a seat promotes the earliest waiter (another member's cancel is still 409
and promotes nobody), leaving the waiting list frees nothing, and with nobody waiting the seat returns.
The officer sees every registration, with the member's name, through Admin's API; a member gets 403 on Admin.
Admin cannot write `seats_taken` or lower `capacity` below the seats taken.
