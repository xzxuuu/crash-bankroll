# Crash Bankroll

A crash game on Solana: an Anchor program that owns the bankroll and settles every
round, a Node engine that drives the rounds and cashouts, and a web client.

Every round outcome is decided by a server seed that is committed to before the round
starts and revealed after it ends. Players can place bets with an auto-cashout target,
and the engine pays them the moment their target is reached — before the crash, so the
outcome can never be front-run against them.

## Layout

`postgres-persistence.ts` is the production data store, and its queries are run against a
real postgres by `scripts/local-chain/postgres-e2e.sh`, which starts a throwaway cluster on
a free port and throws it away afterwards. Set `TEST_DATABASE_URL` instead to point it at a
database you already have. A stubbed client can only show that a statement was written the
way it was meant to be; a database is what says whether it is accepted, whether a
transaction really rolls back, and whether two connections racing one bet produce one bet.
That distinction earned its keep immediately: the first run against a real server found that
the API could not have started at all, and that every replayed bet event raised an error
instead of being recognised as a duplicate. Both are described below.

Around those queries, the mapping from row to record is pinned column by column against a
stand in client, which runs without a database and so stays part of the default suite.
Reading a row back is where a wrong column does the most damage, so a lamport amount larger
than a safe integer has to survive the round trip exactly, because that is the reason it is
a bigint at all, while a round id or a multiplier past the safe range is refused, because
there is no exact way to keep one and carrying on would mean a round that is not the round.

The idempotency around a replayed chain event is covered the same way, and it is the part
worth having covered. Every write path ends in an `on conflict`, so a replay falls through
to what was already stored rather than recording a second bet, which would pay a player
twice. A replay whose payload or whose bet disagrees with what is stored is refused rather
than accepted, which is the only thing stopping a replayed event from redefining a bet
players have already seen.

A player's own bet is fetched by the pair rather than by scanning their round. The round's
bet list comes back newest first, so a scan misses anyone who bet early on a busy round, and
a cashout request for them is answered BET_NOT_FOUND for a bet that is on chain and owed. The
unique index on `(round_id, player)` is the cheap way to ask the question that is actually
being asked, and a settled bet is excluded so a paid one cannot be cashed out twice.

The engine and the program do not use the same vocabulary for a round, and it matters when
checking whether the client mirrors the program. The program has no countdown status at all:
its statuses are waiting, active, crashed, settled and voided, and it accepts a bet only while a
round is waiting or active. The engine counts down before the round starts on chain, so its
countdown sits over a chain round that is still waiting, and a bet placed during it is accepted.
A client that copied the program's list literally would close the form during the countdown and
refuse bets the program would have taken. `waiting` and `countdown` on the client side are both
`waiting` on chain, and `active` is `active`.

The engine lease is tested through a mocked client, and the branch that matters is the one that
reports the lock lost: a lease whose holder cannot tell is worse than no lease, because the
operator sees a healthy engine while two of them settle the same rounds. Making that check
always answer true fails the tests, which is the only reason to believe it works. It also pins
the keepalive, since the lock lives on the session and a connection reaped for idleness hands
the lease to whoever asks next.

`npm run check` begins with a pass over the chain harness's invariants, because the recurring
defect in this repository has not been in the protocol code. It has been changing a contract and
verifying the file that changed instead of the files that depend on it: three guards written
against the path that was taken and assumed on the path that was not, a deposit total made
required without updating the runner that supplies it, and a commit message claiming all three
runners were wired when two were. Each was caught later and by hand, which is not a process.

So the properties now live in a gate rather than in anyone's memory: every runner asserts that
its suite actually ran, the state file has a writer and that writer refuses to record a
deployment whose pool failed, the runner supplies what the audit demands, and the eject button
still refuses a foreign cluster and a program that has not emptied. Removing the guard from the
local gateway runner makes it fail, which is how it was checked.

The local gateway suite refuses a pool that has already played rounds, because the pool that
init reports as already initialised is not evidence that it is the one this run created. The tick
signer is stable between runs, so a stale validator still holding the port looked exactly like a
fresh one, and the suite came out reliably 11 of 11 or 4 of 11 with nothing in between, failing on
RoundAlreadyActive and rounds already in flight. It now reports how far the pool has been used and
the runner refuses anything above zero, with ALLOW_DIRTY_POOL to override.

`npm run check` gates everything, and it has now caught two defects in this repository's own recent
work: a commit whose Rust assertions went in unformatted, and a commit whose test passed at runtime
while never typechecking. Both were green in the suites they belonged to, and both were only visible
because the gate runs fmt and typecheck before the tests rather than after.

**What mock mode does not prove.** No gateway implements the bet instruction: the engine reads
placed bets as chain events and never submits one, which is correct, since players place their own.
The mock synthesises those events to stand in for players, so it models none of the rules
`place_bet` enforces, the pause check, the cap on a single bet's profit, the ratio widening limit,
or the profit reserve. A green mock suite therefore says nothing about any of them. Those rules are
covered by the chain suite against a real validator and by the client before it signs, and by
nothing else, which is worth stating plainly so a green run is not read as more than it is.

The mock gateway refuses to start a round on a paused pool, because the program does. It did not,
and that is the whole risk of a mock: a rule it fails to enforce appears to hold in development and
in most of the suite, and then fails on a cluster. The reasoning for guarding it was already
written next to the commit instruction and had only been applied there, which is how the gap was
easy to miss rather than obvious.

Every range the client checks a value reported by the pool against now comes from the shared
fixture rather than a number the client restated: the house edge, the payout ratio, the unbonding
window and the LP decimals. Two of them were wrong, one was correct but unbound, and the sweep that
found them is a single mechanical step rather than a judgement call.

The pool's payout ratio range is pinned the same way, and the client had it wrong. It accepted any
ratio up to 10000 while the program stops at 5000, so a ratio the chain would refuse was taken at
face value and used to size the gross payout cap, which makes a bet the program rejects read as
acceptable in the form. That is worse than showing no cap at all, because the player is then told
their bet fits.

The single bet profit cap is pinned as a formula, not only as a constant. The program floors it and
the client checks it with an exact comparison, which agree for whole lamports only as long as the
floor is there. Removing it permits one lamport too much on every bet and says nothing. The vectors
are deliberately totals whose share of the stake is not a whole number, because those are the only
inputs where a floor and a rounded value differ.

Every constant that exists on both sides of the language boundary is now pinned to the shared
fixture rather than agreeing by coincidence, because a client guard written against its own copy of
a range only checks the program while the two copies match. The house edge bounds were the last
such pair, after the LP decimals and before them the risk limit.

The LP token decimals are pinned the same way the risk limit is: the program sets the hSOL mint
from its own constant, the client renders balances with its own copy, they agreed at 9, and nothing
made that a fact. Both now read the number from the fixture they already share, so changing either
side has to change the other or fail a test. The client constant is also exported from the package
index now, because a constant nothing outside can read is a constant nothing can check.

The two implementations validate the house edge against the same range. It used to be checked only
for looking like a bps value, from 0 to 10000, while the program and the Rust maths both refuse
anything outside 1 to 2000, so the client could derive a crash point, display it to a player, and
have the chain refuse it. An exported bound that nothing enforces is worse than no bound.

A payout that cannot be represented is refused rather than wrapped, and that path is pinned by hand
because every payout vector divides comfortably inside u64 and the fixture cannot express an error.
Wrapping there would hand a player a small number against a large stake, which is the worst
possible failure in this codebase and the one most easily introduced by a cast.

The shared math vectors include cases where the share maths has to round down, because every
other case divided exactly. The floor is what leaves a remainder behind when someone withdraws, and
that remainder is real: it is the dust the on chain audit finds and classifies. Rounding up instead
fails both the deposit and the payout property tests in Rust and the matching ones in TypeScript.

`npm run check` also reads vitest's per-file numbers and fails when a file reports success without
executing a single assertion, so an aggregate pass cannot hide a file that tested nothing. The four
projects that are legitimately all-skipped without a cluster they are not connected to are named in
the script, because a file silently executing nothing has been indistinguishable from one that was
not told to run.

A devnet run in which every test skipped is a failure, not a pass. vitest exits zero when
nothing ran, and that is the one outcome this harness must never report as success: a
duplicated key in the state file put a two line address into the environment, every test
skipped on a missing variable, and the run printed a green summary. The count is read from
vitest's own summary so it follows the suite as it grows, and a partial run says how many were
skipped rather than passing quietly.

The devnet state file is written whole by the deploy script, from the values that deployment
actually used. It used to be read by the runner and written by nobody, so it was maintained by
hand and accumulated keys from deployments that had been superseded. That is not a cosmetic
problem: a duplicated key there does not fail loudly, it skips the entire suite and still reports
success, which is how several devnet runs quietly tested nothing at all.

The devnet audit refuses to reconcile the pool against a guessed deposit total, since a wrong
guess reads as the protocol losing money. That makes the total an input to a run rather than a
detail of the audit, so the state file records it and the runner checks it before starting: a
state file missing it passes every address check and then fails at the last step, which is the
worst place to find out.

Recovery can be checked without touching anything: `devnet-close-program.sh --pending` reports
how much code a program is holding and whether its shrink has landed, so a rerun after a long wait
for an epoch boundary can see the state without uploading an empty program a second time.

**Reclaiming rent from a deployed program does not work, and that is a measured result rather
than an untested assumption.** A 702141 byte ProgramData account was upgraded twice on a throwaway
program, once to a 952 byte program and once to a 301056 byte one. Both transactions returned
`err: None` with `confirmationStatus: finalized`, and the account stayed at 702141 bytes holding
3.567527 SOL, checked at 30 second intervals for four minutes and then three more. The loader
does not shrink a ProgramData account when the replacement is smaller, so the first step of the
recovery cannot happen and none of the steps after it can either.

An earlier 101KB program appeared to shrink and returned 0.514 SOL, which is what made this look
possible, and it has not been reproduced. The 101KB case is the one result here that could not be
repeated, and the generalisation from it was wrong: the ejection was reported as verified when it
had worked once on the smallest case tried.

So the rent in a deployed program is, in practice, stranded until the program is closed by someone
with the upgrade authority and a working recovery path, and there is not one. Roughly 10.7 SOL is
sitting in three such accounts on devnet.

Reclaiming the rent from a deployed program is possible but strictly ordered, so
`devnet-close-program.sh` prints the plan and does nothing unless told `--confirm`: empty the
code, close the ProgramData account, which is only legal once empty, then close the Program
account. Almost all of a deploy's cost is in ProgramData, since rent-exempt minimum scales
with program size, and the failure mode is a program that is empty and therefore dead rather
than an error, so the order and the confirmation are the point. It refuses any cluster that
does not look like devnet. Pool sol does not come back this way; it leaves through the
program's own withdrawal, which respects the unbonding period.

The devnet pool script refuses to run without an explicit tick signer, and says so plainly if
the pool it finds was created under a different one. Both exist because it used to generate a
throwaway keypair and let the program store it as the tick authority: the key signs every
cashout, so such a pool can never pay out again, and because it then looks initialised for
that ephemeral signer, no correct keypair matches it either. The symptom arrives much later as
a gateway refusing to start because the tick authority does not match, which reads as a
configuration fault rather than as a signer that was thrown away.

The socket size limit counts bytes, and the test that pins it fails if it counts characters
instead. That limit is the only thing between a client and the engine's memory, and characters
are not what a socket costs: three byte characters are one UTF-16 unit each, so counting them
let a client send three times the intended load in any language that is not Latin.

A socket that errors is logged; a socket that closes is not. An error is reported separately from
a close, so treating the two alike means a client whose connection broke looks as though they
navigated away, which is the sort of thing nobody can then reproduce. An ordinary disconnect stays
quiet, so the one error that mattered is not drowned.

The engine's pause check fails open, deliberately, because the program refuses to commit a round
on a paused pool, so an unreadable pause state costs a rejected transaction rather than a round
played while paused. It says so when it does, because a paused pool that cannot be read looks
exactly like one that is not, and the symptom otherwise is an engine that keeps trying to start
rounds which cannot start with nothing to explain it.

Every Solana gateway error that carries a cause unwraps it into its message, including the
transaction failure, which is the one an operator actually meets. A signature identifies the
transaction for someone with an explorer; the reason is what says what to do next. Two errors in
that file disagreed, and the one that disagreed was the expensive one.

`describeCause` decides what an operator reads when a Solana write fails ambiguously, and it is
tested on a chain of nested causes rather than a single error. That is the case that matters: the
runtime wraps the real reason, so a message that stops at the wrapper reports every failure as a
confirmation timeout. A system program refusing a transfer it could not cover was reported as
`custom program error: 0x1` with nothing to say which transfer, and took hours to trace, because
nothing unwrapped it. Truncating the chain fails two of the tests.

Anchor mode's required-field validation is covered, and one branch was removed rather than
tested: `SOLANA_IDL_PATH` carries a default of the committed IDL, so a check that it was supplied
could never fire. Dead protection reads as live protection. Where a required field looked optional,
it turned out to be by design: the gateway takes the program id from the IDL address when none is
configured, so demanding it would make an inline IDL unusable on its own.

The round state cache says so when a write fails. It has a safe fallback, since state is rebuilt
from the chain, so the engine keeps settling rounds either way, and that is precisely why the
failure needs saying out loud: a cache that stopped being written looks identical to one being
written normally, and the only symptom is unexplained extra work.

The production replay protection covers its claim path directly, because one property of one call
carries the whole guarantee: the claim has to be a single atomic set-if-absent with an expiry, and
dropping the `NX` would let two requests with the same nonce both believe they were first while
every other test stayed green. The in process fallback is pinned too, including the part that
is a hazard rather than a feature: a claim that went through redis is invisible to the fallback,
so the same nonce can be taken again once redis goes away. That is written down as the reason the
fallback is opt in, rather than asserted away.

The production replay protection had no test at all, and reading it turned up a default worth
changing. When redis is unreachable it can fall back to keeping used nonces in process, which is
correct for one instance and wrong for two: a per process set stops a replay on the instance
that saw it and not on any other. Production already passed the flag to refuse that fallback,
so nothing was wrong in production, but the class defaulted the other way and only one call site
got it right. The default is now to fail closed, so a future caller gets the safe behaviour
without having to know that the fallback is unsafe at scale.

Four of the program's error variants are declared but raised nowhere. They are kept, because
removing one renumbers every variant after it and an error code a client decodes by number is a
public interface whether or not this repository decodes one. What is not kept is the ambiguity:
a test now walks the enum and fails on any variant that is neither raised somewhere nor listed
as reserved on purpose, so a name added without a matching raise cannot slip in. It is verified
by adding an unwired variant and watching it fail.

The same rule was missing in three places before it was missing in one, which is the whole
argument for checking the pattern rather than the site. `lib/program-rules.test.ts` is the
answer to that: it walks every rule the program refuses a transaction for and asserts the
client covers it, so a fourth miss fails a test rather than depending on someone happening to
look. It is verified as a real gate by removing a rule and watching it fail, which caught that
the first version of it was too weak to notice.

A pause stops new risk rather than freezing players who are owed, and the client has to say so
in the place it matters. The websocket already carries the pool's paused flag and the staking
panel shows it as a vault status, but the bet form did not look at it, so a player whose pool was
paused was offered a form, signed a transaction, and watched the program refuse it. The guard
lives in `lib/bet-guard` with its own tests, since the client tests that directory as pure logic
and a component test would need a renderer this project does not have. It refuses only once the
bankroll has been read: until then the form has nothing to refuse on, and turning a bet away
because a message has not arrived yet is worse than the pause it is watching for.

The withdrawal path had the same gap, in both directions. The program refuses a withdrawal
into a paused pool and the client never asked, so a player signed into a refusal. It also
refuses one whose derived amount is zero, and the client only compared the LP amount against
the wallet balance, which a very small share of a large pool passes while the paid amount
floors to nothing: real tokens, a real balance, and an invalid amount from the program. Both
rules are checked now, in `lib/withdrawal-guard`, against the LP supply the bankroll already
carries, which is the same supply the program uses for the amount it would pay.

A bet is bounded twice by the program: net profit against a cap the program fixes, and gross
payout against a ratio each pool sets. The client checked only the second, so a pool whose
payout ratio had been widened above the first offered bets the program then refused with a
reserve violation, which the player found out from the chain rather than from the form. Both are
checked now, and the program's constant is published from the shared test vectors and asserted
by the program itself, because two copies of a cap that has to agree drift, and this one
would drift silently.

The post crash sweep is covered by a test that gives it a round of a hundred and twenty
players who are all owed, and requires the engine to keep answering status reads while the
sweep works through them, then to settle the round having paid every one. The sweep runs off
the state queue on purpose, because paying a bet persists its settlement and that re-enters
the queue, so a sweep on the queue would wait on a task that cannot start until it returns.
The test is checked against that mutation: moving the sweep onto the queue makes it fail.

The program side carries the same properties, because the program and the engine have to
agree lamport for lamport. A disagreement is a bet the engine records as settled while the
chain refuses it, or a crash point the engine cannot reproduce from the seed it was given,
and the shared fixture only pins the values both were written to produce. Dropping the plus
one from the program tick bound fails three tests, and rounding the floor division up fails
five, so the coverage is on both sides of the boundary rather than only where the fixture
happens to have entries.

The crash math has property tests over a seeded generator, so a failure is reproducible from
the seed in its name. These are the numbers a player's money is computed from, and the
failures that matter in a curve live at the boundaries and in the rounding rather than at
any value a hand written example would pick. Each property was checked by mutating the
source to break it: rounding a payout up instead of truncating fails the truncation
property, and removing the plus one from the tick bound fails the bound property. A
property that cannot fail is not covering anything, and the first version of the bound
assertion passed with the plus one removed, which is why the value is now pinned directly
rather than through a lower bound.

The mock chain records the multiplier a bet was settled at rather than recovering it from the
payout. A payout is a truncated division, so the multiplier is not in it: a bet of 7 lamports
settled at 1.50x pays 10, and recovering gives 1.42x. The real gateway reads the multiplier
from a stored field, so the mock was the one place in the codebase reporting a settlement the
chain never made, and the engine decides what to do with a settlement partly from that answer.

The mock chain answers `getBetPlacedEvents`, so the recovery path is testable without a
validator. A bet is on chain whether or not the engine saw the event, and a missed
subscription message is an ordinary kind of loss rather than a fault, so the pre crash drain
and the post crash sweep re-read the round to pick it up. With the mock unable to answer
that read, a bet whose event was dropped is never ingested at all and no path can pay it,
which is the loss the re-read exists to prevent. The mock can place a bet without
notifying, and can be made to fail the re-read, so a test can show the re-read is what is
doing the work rather than assume it.

A bet event for a round the engine has not adopted is held rather than ingested, and the
backlog of held events is bounded so a stream for a round nobody owns cannot grow without
limit. Passing that bound is a bet this engine will not ingest, and the backfill that
normally recovers a missed bet only covers the round being worked on, so the drop is logged
with the bet id rather than discarded: the stake is on chain, and nothing else would say so.

`listBets` takes an offset as well as a limit, and the order is stable by id as well as
creation time. The engine reads a whole round in pages rather than accepting one window,
because the two places that read a round back are both looking for the bet placed first and
still unpaid, and a window returns the newest. A bet past the limit would be a player the
engine owes and has never heard of, which is the failure the read exists to prevent. The read
is bounded at about 32k bets and logs if it gives up, so an exhaustion is visible rather
than a payout quietly dropped.

The schema underneath is pinned by reading it, since each constraint the layer relies on
failing is also quiet: the `on conflict` clauses are only no-ops because the unique
constraints they name exist, and a settlement is bound to its bet by a composite foreign key
that is the only thing refusing a payout attached to the wrong round, player or amount. The
status constraint is pinned because the engine maps a voided round to settled before it
writes, and anything added to the engine later has to follow it there. The real database
run is what proves the same statements hold against postgres rather than against our reading
of them.

What the real database found is worth recording, because both failures were invisible to
everything else. The migration opened and closed its own transaction, and postgres.js
refuses a multi statement script that carries its own `BEGIN` on anything but a dedicated
connection, so with the default pool of ten the migration raised `UNSAFE_TRANSACTION` and
the API could not start. The migration no longer carries transaction control and the driver
holds the transaction instead, which keeps it atomic and works on any connection in the pool.
Separately, a `jsonb` column comes back from postgres.js as text rather than as an object,
so the replay path compared a string against fields and called every duplicate malformed,
turning the duplicate the idempotency marker exists to absorb into a hard failure. The stored
payload is parsed before it is compared.

| Path | What lives there |
| --- | --- |
| `programs/crash-bankroll` | The Anchor program: rounds, bets, cashouts, staking, withdrawals, void recovery |
| `apps/api` | Crash engine, Solana gateway, HTTP API |
| `apps/web` | Next.js client |
| `packages/shared` | Crash math, tick-proof messages, cross-language test vectors |
| `scripts` | Operator tooling, including the stranded-round void tool |
| `scripts/local-chain` | Local validator harness, postgres e2e harness, and devnet deployment scripts |

## The program

State accounts:

- `HousePool` — authority, tick authority, house edge, stake, LP supply, reserves, the
  round cursor, and the withdrawal queue total.
- `GameRound` — per round: seed commitment, client seed, status, crash multiplier,
  totals, and the resolved payout.
- `RoundTiming` — a separate PDA holding `start_timestamp`, so `GameRound` can stay a
  frozen layout.
- `UserBet` — one per player per round, including the `cashed_out_multiplier` actually
  paid.
- `WithdrawalRequest` — a queued withdrawal and its `unbond_at`.

Round statuses are `waiting → countdown → active → crashed → settled`, plus `voided`.

### Money path

Bets are held in two reserves, `active_wager_reserve` and `active_profit_reserve`, and
every instruction re-derives the invariants rather than trusting its inputs. The vault
must always cover staked plus both reserves plus queued withdrawals. Finalization moves
uncashed stakes from the wager reserve into the bankroll, which is why the solvency floor
is *invariant* across a settlement — a property the Rust tests assert directly.

Withdrawals are queue-only. `withdraw_bankroll` moves LP tokens into a request with an
`unbond_at` window and does not transfer SOL; `claim_withdrawal` pays out once the window
has passed. A request blocks a second request from the same player.

### Tick authority

The engine cannot forge a payout. Each tick is authorised by an ed25519 signature from
the pool's tick signer over a domain-separated message that binds the program, the pool,
the round, the player, the multiplier and the elapsed time. The program recomputes the
same message, and a proof is good for exactly one payout because the `UserBet` PDA is
per round and player and `claimed` blocks a replay. A proof also cannot pay more than
the bet's own `auto_cashout` target.

### Void recovery

If the engine dies mid-round, the round is stranded: it holds player funds and blocks
every later round through the seed-chain rule. `void_round` lets the authority clear it
after a one-hour grace period measured from `start_timestamp`, and requires the
committed server seed so the chain of seeds stays verifiable. A round that was committed
but never started, and holds no wagers, can be voided immediately. Reserves are released
and the seed chain is preserved.

`scripts/void-stranded-round.mjs` is the operator tool. It validates the commitment,
grace and status before signing, supports `--dry-run`, and confirms by signature status
rather than `signatureSubscribe` so it works against RPCs that do not serve pubsub.

A crashed round that holds no wagers is voidable at once rather than after the grace
period, because a round that is closed to further bets exposes no player funds. That is
what makes an unsettleable round cheap to clear rather than a one hour stall.

Only a round the engine genuinely does not own is reported as `chain_round_diverged`,
and that is the signal that points an operator at the void tooling. The chain is
legitimately one round ahead of the round the engine has adopted while a round is being
started, and the engine marks itself running before it has prepared its first round, so
both of those used to be reported as a stranded round on every round transition and every
restart. A void at the wrong moment destroys a live round that has player funds in it, so
an engine that has no round of its own yet reports `engine_starting` instead. Readiness
still fails in that state, because a round with funds in it is not being served.

A paused pool is an operator action, not a fault. The pool refuses deposits, bets, new
rounds and withdrawals while paused, but deliberately still pays cashouts and settles
rounds, so a pause stops new risk rather than freezing players who are owed. The engine
reports `pool_paused` so the reason is legible and readiness fails while the pool cannot
serve.

Two engines settling the same rounds would pay a player twice, so an anchor instance takes
a postgres advisory lease before it starts and refuses to come up if another instance holds
it. The lease is a claim on a database session, not on the process, and a session that is
replaced by the driver takes the claim with it, so the engine also asks whether it still
holds the lock and reports `engine_lease_lost` when it does not. Losing the lease is a
reason to stop serving, not a reason to keep settling on a claim that has moved.

The engine waits a pause out instead of dying on it. A pause landing between rounds would
otherwise make the next commit fail, and the lifecycle error path clears the engine's
timers without recovering, so the pool would need a restart. Before starting a round the
engine now checks whether the pool is paused; if it is, it starts nothing and re-checks on
a timer, so the round already in flight still settles and gets paid, and the next round
begins on its own once the pause is lifted. The re-check is guarded on the engine phase and
scheduled at most once, so a late or repeated firing is a no-op.

Two earlier notes here were wrong, and both are worth correcting because each one sent the
search somewhere it should not have gone. The first said the deferral stalled settlement on
the state queue, once the underlying timer drop was fixed. It did not. The settlement was
never blocked: it was ordinary asynchronous work that had not been given real time to
finish, because the test that appeared to catch a stall advanced a manual clock in a tight
loop instead of waiting. Given real time, the round settles with the pause held. The second
said the drop had been masking duplicated retry loops. Reading the code says otherwise: the
crash drain retry keeps its own handle and its own guard, and the active tick reschedules
exactly one successor per fire, so both loops were already idempotent.

The lesson is about how the bug was looked for, not about the pause. An apparent hang in a
deterministic test is a claim to be tested before it is believed, because the test harness
is at least as likely to be at fault as the code. The pause is covered by a test that
settles the live round, asserts no new round is committed while paused, and asserts the
next round starts once the pause is lifted.

## The engine

`apps/api` runs a single-leader engine that:

- follows the on-chain round cursor and refuses to start against a divergence or an
  unadoptable in-flight round rather than orphaning it;
- pays auto-cashouts the moment their target is reached, and drains any that remain due
  before the crash. This is the only chance to pay: `finalize_round` pays nothing back to
  players and the program rejects a cashout once the round is no longer active, so a
  target that is still unpaid when the round crashes is money the player never receives.
  A payout whose elapsed time does not yet satisfy the program's multiplier bound is not
  sent at all, because such a proof is certain to be rejected.
- If a due payout still cannot be made, the crash is **held** for a bounded period
  rather than proceeding. The round stays active, the payout bound grows with chain
  time, and a retry inside the hold usually succeeds. The hold is deliberately bounded:
  a round that cannot resolve blocks every later round through the seed chain, so it is
  released after `CRASH_DRAIN_MAX_HOLD_MS` and the loss is reported as
  `unpaid_cashouts` rather than absorbed quietly;
- tracks cashouts it could not pay and reports them as `unpaid_cashouts`, because
  finalizing a round forecloses the payout and that must never happen silently;
- confirms transactions by signature status with a real deadline, because a hosted RPC
  can be slower than any default and a timeout says nothing about whether a transaction
  landed. A signature that is never seen is re-broadcast with the identical bytes, which
  cannot pay twice, and any retry checks the chain first so it adopts a payout the
  previous attempt already made.

`GET /ready` reflects invariants, divergence, and money that can still be acted on.
Backlog such as a cashout waiting for the crash is informational, and a cashout that has
already been written off is reported but never gates readiness, because finalizing the
round made it unretryable: leaving it in the readiness set would take the service out of
rotation permanently over an event that can never be resolved. Blocking readiness on
either of those would mean a permanently unready service.

## Testing

```sh
npm run check                       # idl verify, lint, typecheck, unit tests, build
cargo test --workspace --locked     # program unit tests
```

The chain tests need a validator and are not part of `npm run check`:

```sh
./scripts/local-chain/gateway-e2e-retry.sh
```

The postgres tests need a database and are skipped unless asked for:

```sh
brew install postgresql@16     # or set TEST_DATABASE_URL to a database you have
./scripts/local-chain/postgres-e2e.sh
```

That starts a throwaway cluster on a free port, runs the persistence and lease tests
against it, and removes it on the way out, including on failure.

The gateway suite derives each round's server seed from one deterministic chain indexed by the
absolute round id, so a chain sized for a pool starting at round zero runs out on a pool that
has already been through some rounds. That is invisible on a throwaway validator and it made
the suite unusable against devnet, where the pool keeps the round ids it has used. The chain
is now sized from where the pool actually is.

A full run is expensive on devnet, and the cost is the stakes rather than the fees: each test
funds its players from the authority and the money stays in the house. A clean run of the
whole file spends roughly 1.4 SOL, so a pool that has to survive several runs needs funding
each time, and the authority balance is worth watching.

`./scripts/local-chain/devnet-e2e.sh` runs the gateway suite against devnet rather than a
throwaway validator, and audits the money afterwards. This is for proving behaviour on the
program that is actually deployed, not as a replacement for the local harness: the suite
assumes a clean chain and devnet accumulates, so state from earlier runs is still there.
Everything it needs is in `.chain-work/`, including a private endpoint in `devnet-rpc.env` as
`DEVNET_RPC_URL` for when the public one is rate limiting. `--audit-only` skips the suite and
just reconciles the bankroll.

The suite funds every player wallet out of the authority, so a dry authority fails part way
through with a system program error that reads like nothing to do with money. The script
checks the balance first and says so plainly rather than letting it happen.

The chain harness builds the program with a one-second void grace, runs both chain phases
on a throwaway validator, and restores the production program id on exit. It creates its own
work directory (`.chain-work/`, gitignored) and its own test program id, so it needs no
setup. `CHAIN_E2E_REPO` and `CHAIN_E2E_WORKDIR` override the defaults.

The gateway phase covers the round lifecycle, a tick proof that overpays, the payout
ratio, a withdrawal queued under a live round, the withdrawal lifecycle, and void
recovery. Two engine phases follow: one injects a manual clock and scheduler to drive
time deterministically, and one lets the engine use its real clock and real timers. The
second exists because a manual clock is the wrong tool on anything but a local
validator, and it is the only test that covers the engine the way production runs it.

That real-clock test found a real loss. A bet can land on chain in the same instant the
crash fires; if the engine has not seen it yet, the program would refuse to pay once the
round is no longer active, and the player's stake would be forfeited with nothing
logged. The crash path now takes a final look for the round's bets and lets any intake
finish before crashing, and the program accepts a cashout that arrives after the crash
for the case where that is still not enough.

### Payouts after the crash

A withdrawal queued under an unpaid bet is measured against that bet's reserved profit, so
the post crash payout is never encumbered by it. A round that took wagers cannot be given
back the way a round with none can, which is why a test that bets settles the round it
created rather than leaving it for the next one.

Finalizing a round pays nothing, so a cashout that misses the window before settlement
is gone for good. The program therefore accepts a cashout while the round is crashed, up
to and including the crash point, and refuses anything above it.

Capping a post crash payout at the outcome is not sufficient on its own. A bet whose
target is *above* the outcome never reached its target, so that bet is lost, and letting
the player take the outcome anyway means the highest target anyone can think of always
wins: set one nothing will reach, wait for the crash, and collect. The program therefore
also requires the bet's own target to have been reached, which at or below the crash point
it certainly was, because the round passed it on the way there. The engine's sweep already
filtered on exactly that, which is why the flaw was in the program and not in the engine.

The crash point cannot be published when the round is committed, because a player who
could read it would know when to cash out while the round was still open. It is
published instead at the instant the round busts, which is the first moment it can be
public without handing over the outcome mid round. Since the engine chooses that
number, settlement recomputes the outcome from the seed and refuses to finalize if the
two disagree. That check is worth being precise about, because it is easy to overstate.
It does not claw back a payout that was already made, and it is not what keeps the house
solvent: a tick authority that announced a false point could already pay any target it
liked while the round was live, and the engine holds that authority. What the check
actually buys is that a round is never finalized on a lie, so a mismatch surfaces as an
alarming, unsettleable round rather than quietly wrong books, and the payout ceiling in
between is bounded by the tick proof the player already had to present. The only harm a
false announcement adds is stalling a round, and a crashed round with no wagers exposes no
player funds, so the authority can void it at once instead of waiting out the grace
period.

The engine sweeps the round's stored bets for anything still owed immediately before it
settles. It works from the stored bets rather than the in memory cashout queue, because
a bet that landed at the crash instant is ingested after the pre crash drain has already
run and so never reached the queue. Before reporting a player unpaid it asks the chain,
since a stored bet can lag a payout that actually landed, and it never lets a failed
payout stop the round from closing.

That wait is bounded in polls as well as in time, because it runs while the round is open
for settlement and every later round waits behind it. Polling the chain on a deadline alone
allowed about eighty iterations and a hundred and sixty requests inside twenty seconds,
which a rate limited endpoint cannot answer while the pool is waiting on it.

Waiting for the chain to allow a payout is bounded in real time, not on the engine clock,
because the program will not pay a target until its tick bound has reached it and that
bound runs on the chain clock. A deadline on any other clock either gives up before the
chain has caught up or waits for a clock nobody is advancing. The sweep polls the same
bound function the program mirrors rather than inverting the curve, which is off by one
at the boundary.

### What is actually deployed

Which binary is on a cluster is a question to answer from the chain, not from memory. The
engine builds every transaction against the program instruction set, and the program refuses
to act as any id other than the one it was compiled for, so a stale binary is a crash at the
first write rather than a wrong number.

`scripts/local-chain/devnet-verify-binary.mjs <programId> <local.so> [refA] [refB]` pulls the
program bytes out of the program data account and compares them with a local build. Two local
builds of the same source are byte identical, so a difference against a cluster is a real
difference rather than build noise. The one case that is not a behavioural change is a
reflowed source: rustfmt moves line numbers, and those are recorded in the binary, so a
formatting commit changes a hundred and thirty odd bytes without changing the program. The
script therefore also compares the source behind two references, and separates the code
before the first `#[cfg(test)]` from the tests, because tests are compiled out of a deployed
binary and cannot explain a byte difference.

Run against devnet, the deployed program is byte identical to a build of `847c1cc`, the commit
whose devnet run proved the late cashout path, and the program code in this tree is token
identical to that commit. The later commits touched tests and formatting only. So the late
cashout proof applies to the program in the tree, and that is now checkable rather than
asserted.

### Reading the money back off a cluster

`scripts/local-chain/devnet-audit.mjs <programId> <authorityKeypair.json>` reads the bankroll
and every round back off a cluster and checks that the money adds up: the sum of each round's
wagered minus paid, against the pool's staked total less what was deposited. That
reconciliation is the thing a player is trusting when the numbers stop looking right, so it
should be checkable against the chain rather than only against a mock. Set
`DEVNET_DEPOSIT_LAMPORTS` when the deposit was not 4 SOL.

It reports the unaccounted amount rather than a yes or a no, because a withdrawal is the one
other thing that moves the bankroll and a withdrawal amount is floored, so its remainder stays
behind. A lamport or two is that. A material delta is not, and the script fails on one. It
also names a round that is crashed while holding wagers, which is stranded: a pool cannot
start another while a round is live, and reclaiming needs a revealed seed that a suite holds
only in a terminal file it deletes when it finishes.

A crashed round cannot be voided once it has taken wagers, however much of it has been paid
out. The no grace path is gated on total wagered being zero outright, and that gate is not
about money at risk: a void returns wagered less cashed, so voiding a round whose payouts
already went out would be a second settlement. Finalizing is the only thing that closes a
crashed round holding wagers, which is why that is what the audit says it needs rather than a
void, and why a stranded round is not something a test can quietly clean up after itself.

The crash cap is worth stating precisely, because it is easy to misread as applying always.
A cashout is bounded by the tick proof while the round is live, and only once the round has
crashed is it also bounded by the outcome. That is what the pre crash window is for: a player
who took their target during the round did so against a bound the engine signed. It also
means a payout above the round's committed `crash_multiplier` is not by itself a fault, if it
happened before the crash, and a round whose committed crash is 1x is scheduled to crash at
zero elapsed time, so the engine never offers a window for one.

## Devnet

The current build is deployed to devnet and the post crash payout path has been run there
against a public cluster, not only a local validator: a bet whose target the round reached
is paid after the crash, and a bet whose target it never reached is refused. That second
case is the one that matters, because it is the difference between the window paying a
player who is owed and handing the house a win to anyone patient enough to want it.



```sh
./scripts/local-chain/devnet-deploy.sh
./scripts/local-chain/devnet-upgrade-void.sh
./scripts/local-chain/devnet-publish.sh
```

`devnet-publish.sh` publishes under a program id other than production. The program checks
at runtime that the id it is executing as is the one compiled into it, so a binary built
for the production id fails every instruction at another address with
`DeclaredProgramIdMismatch`. The script builds for the target id, uploads it, and puts the
production `lib.rs` and IDL back afterwards, verifying the restore rather than assuming
it, because a tree left declaring an id it does not ship is worse than a failed upload.

Publishing a new id costs about 3.56 SOL of buffer rent and about the same again for the
programdata, so roughly 7.2 SOL has to be available at once. Closing a program reclaims
the programdata, and closing the buffer reclaims the rest.

Every cashout is authorised by the pool's tick signer, and the pool records that key at
initialisation, so the key a pool was created with has to survive. The local harness
regenerates its own tick signer on every run, in the same work directory the devnet
tooling uses, so sharing one file between them silently invalidates a deployed pool: the
pool keeps naming a key that no longer exists on disk, and every cashout is refused with a
mismatch at startup. Give a persistent cluster its own tick signer file, and never point
one at the other.

Chain tests give the pool back whatever they left behind, through an `afterEach` that
reclaims any active round that took no wagers. Without that, a test that fails part way
leaves a round holding the pool's only active round slot, and on a durable cluster that is
permanent, because voiding the round needs the committed server seed and nothing else has
it. A round that did take wagers is left alone and reported, since the program refuses to
void one and quietly doing something drastic to it would be worse.

Closing a program does not return the bankroll a pool was funded with. The vault is a
program owned account, so its SOL stays put when the program account closes, and a pool
funded before a redeploy has to be funded again afterwards.

`void_round` always requires the committed server seed, so the seed chain stays verifiable,
which means a round whose seed is not recoverable cannot be voided at all. That is worth
bearing in mind against a persistent cluster: a chain test that commits a round and then
fails leaves that round live, and on a disposable local validator that costs nothing. A
scratch devnet pool hit exactly this, because the run that stranded the round had drawn a
random seed chain, and the pool is now blocked behind a round nobody can void. Against a
shared cluster, commit rounds from a seed chain whose terminal is recorded, and clean up
after a failed run, because the local validator being disposable is the only reason this is
usually invisible.

The upgrade script derives its funding requirement from chain state: a binary this size
is uploaded through a rent-exempt buffer that the deploy key fronts, so the balance has
to cover the buffer rent plus the programdata rent delta plus fees even though most of it
is returned afterwards. If an upload fails part way, the script closes the buffer it left
behind, because that account is holding the operator's whole deposit until it does.

**Publishing a new binary to devnet works, but the upload needs verifying.**

An in place upgrade is not possible for this program. The default release build is 701,280
bytes, and every size reduction tried makes it unusable: `strip` removes the symbols the
loader needs to resolve relocations, fat LTO produces several text sections, and even
`opt-level = "s"` leaves relocations the loader rejects. A loader valid build is therefore
the full size, which is larger than the deployed programdata, and the loader refuses a
programdata extension smaller than 10,240 bytes per transaction. A new program id is the
way through.

Deploying to a new id used to fail with a relocation error, which read like the devnet
loader refusing the binary. It was not. The upload script checked the buffer's *length* and
never its *contents*, and a rate limited endpoint leaves the buffer at exactly the right
length with chunks of the write missing. The loader then meets a hole in the program and
reports it much later as a relocation error, which looks like a loader problem rather than
a transport one.

Reading the buffer back settles it. Consecutive attempts produced buffers of exactly
701,280 bytes, the correct size, with a valid ELF header, and thousands of bytes across
nearly two thousand separate regions that were simply zero. The first difference fell at
offset 24,288 in one attempt and 78,945 in the next, so the loss is scattered and random
rather than a fixed truncation. An identical upload to a local validator compares equal.

The repair is to write the same data again. The client's bulk write gives up with its
retry budget spent, but a further `write-buffer` of the same binary fills whatever it
missed, and it can report failure and still have landed, so the comparison decides rather
than the exit code. The script now writes until the buffer compares equal and refuses to
deploy one that does not, so a corrupt program is never handed to the loader.

`set_max_payout_ratio` is authority-only and bounded to 1..=5000 bps, and is refused while
a round is live. The house edge stays immutable for the life of the pool because players
deposit against it, but the payout ratio is a risk limit that has to track the size of the
bankroll: a pool created with a tight cap can never accept an ordinary bet, and without
this there is no way to fix it. Use `scripts/set-payout-ratio.mjs` to change it.

## Notes

- `UserBet` gained `cashed_out_multiplier`, so a deployment that reuses older account
  layouts needs a migration.
- The multiplier bound the program enforces is mirrored in `tickMultiplierUpperBound`
  and checked against the Rust implementation through shared test vectors, because the
  program truncates and allows one more than the raw curve. Comparing the raw curve to
  an integer target is off by one exactly at the boundary, which strands a payout that
  is due.
- The committed IDL must match the compiled program; `npm run idl:verify` checks it and
  `npm run idl:sync` regenerates it.
- The production program id lives in `declare_id!` and in `Anchor.toml`. The local chain
  harness rewrites it temporarily and always restores it.
