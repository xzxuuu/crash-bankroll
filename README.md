# Crash Bankroll

A crash game on Solana: an Anchor program that owns the bankroll and settles every
round, a Node engine that drives the rounds and cashouts, and a web client.

Every round outcome is decided by a server seed that is committed to before the round
starts and revealed after it ends. Players can place bets with an auto-cashout target,
and the engine pays them the moment their target is reached — before the crash, so the
outcome can never be front-run against them.

## Layout

| Path | What lives there |
| --- | --- |
| `programs/crash-bankroll` | The Anchor program: rounds, bets, cashouts, staking, withdrawals, void recovery |
| `apps/api` | Crash engine, Solana gateway, HTTP API |
| `apps/web` | Next.js client |
| `packages/shared` | Crash math, tick-proof messages, cross-language test vectors |
| `scripts` | Operator tooling, including the stranded-round void tool |
| `scripts/local-chain` | Local validator harness and devnet deployment scripts |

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

That builds the program with a one-second void grace, runs both chain phases on a
throwaway validator, and restores the production program id on exit. It creates its own
work directory (`.chain-work/`, gitignored) and its own test program id, so it needs no
setup. `CHAIN_E2E_REPO` and `CHAIN_E2E_WORKDIR` override the defaults.

The gateway phase covers the round lifecycle, a tick proof that overpays, a withdrawal
queued under a live round, the withdrawal lifecycle, and void recovery. The engine phase
drives a whole round through the real gateway and program.

## Devnet

```sh
./scripts/local-chain/devnet-deploy.sh
./scripts/local-chain/devnet-upgrade-void.sh
```

The upgrade script derives its funding requirement from chain state: a binary this size
is uploaded through a rent-exempt buffer that the deploy key fronts, so the balance has
to cover the buffer rent plus the programdata rent delta plus fees even though most of it
is returned afterwards. If an upload fails part way, the script closes the buffer it left
behind, because that account is holding the operator's whole deposit until it does.

The release profile is tuned for size (`strip`, fat LTO, one codegen unit, `opt-level = "z"`,
`panic = "abort"`). This is not only about rent: the loader refuses a programdata
extension smaller than 10,240 bytes, so a program that grows by less than that cannot be
uploaded over an existing deployment at all. Keeping the binary under the size already
deployed is what makes upgrades possible.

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
