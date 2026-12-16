# Formal checks for Foreman

Run from the repository root on a native target with stable Rust (1.88 or later),
Python 3, Java 21, and [Lean 4.19.0](https://github.com/leanprover/lean4/releases/tag/v4.19.0)
on your PATH (or set LEAN to its binary path):

~~~sh
python -m venv .venv-formal
. .venv-formal/bin/activate
python -m pip install z3-solver==4.15.4.0
curl -fsSLo /tmp/tla2tools-1.8.0.jar https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar
echo 'b6cd3c359d6b9f5ee8af6699fb8e0e87606cbbff644954fbe79fd8f4b68da6f7  /tmp/tla2tools-1.8.0.jar' | sha256sum --check
TLA2TOOLS_JAR=/tmp/tla2tools-1.8.0.jar PYTHON=python bash verify/formal/check.sh
~~~

The separate Formal verification CI workflow runs the same script.
It intentionally fails if a negative control passes, if TLC reports an error
other than the intended invariant violation for a mutant, or if Z3 returns
anything other than the expected answer.

## What is checked

| Check | Method | Scope |
| --- | --- | --- |
| Only due jobs start, overlapping schedules stay independent, and no retained key starts twice | Exhaustive TLC model checking | Two logical jobs, three logical minutes, arbitrary delivery and stage interleavings, three stages per run |
| Stages form an ordered prefix, success requires the full prefix, and a terminal failure never advances to a later stage | Same state model | Both success and terminal failure are considered for every modeled step |
| Timestamp floors into a unique half-open 60,000 ms bucket; flooring is idempotent and monotone; timestamps separated by a full minute cannot share a bucket | Z3 checks that each negated claim is unsatisfiable | All mathematical integer timestamps; the abstraction does not establish Rust representability or Chrono calendar ranges |
| Each timestamp belongs to exactly one bucket; the abstract (job, minute) key is stable in a bucket and separates different jobs or timestamps at least a minute apart | Lean 4 kernel checks four theorems, and the same Lean function replays the dispatch trace | Unbounded integers and abstract key pairs, plus 13 sampled native Rust deliveries for the concrete string encoding |
| Production code agrees on representative dispatch and execution traces | Native probe linked to Foreman's actual Rust library | UTC boundaries including pre-epoch values, overlapping schedules, repeated delivery IDs, stage order, previous-output threading, executor error, invalid output, and duplicate versus other batch errors |

The specification files also inject three TLC bugs: accept the same retained
key again, skip the first stage, or continue after failure. Each must produce
a counterexample to its named invariant. For the SMT negative control, a
truncating conversion at -1 ms produces minute 0 instead of minute -1.
The positive trace test evaluates the same SMT conversion on the Rust
probe's input timestamps before checking each expected ID and UTC time.
Lean independently replays the dispatch IDs using its proved minute definition.
The proofs use Lean's standard propext and Quot.sound axioms only; no
sorry or Mathlib is needed. Z3 also checks monotonicity and floor idempotence,
which are not Lean proof obligations here.

## What is assumed or not proved

- The TLA+ instance key is the pair (compiled job key, minute). Job keys in
  the fixture are distinct and stable. TLC uses a fixed predicate to abstract
  matching cron schedules and does not verify parsing, hashing, JSON, or other
  compiler paths. The bounded model is not a proof about all deployment sizes.
- A non-matching delivery or a repeated retained instance ID is modeled as no
  state change. Retention is explicit nondeterministic eviction **after**
  completion or failure; a repeated delivery can start a new run after
  eviction. The model assumes the host implements atomic retained-ID
  rejection; it does not verify retention duration, host failures, or
  delivery guarantees.
- A step represents a logical durable stage result after any host retries,
  not every call to the model or a remote side effect. There is no exactly-once
  guarantee for a runner call. The Rust trace asserts which keys the runner is
  given, not what a remote runner does with them.
- There is no liveness claim. The model permits stutter; it does not guarantee
  that an invocation will eventually be delivered, complete, or be retried.
  The Rust trace test is a finite conformance check, not a refinement proof
  across all Rust/Wasm executions or a live Cloudflare test.

References: [TLA+/TLC](https://github.com/tlaplus/tlaplus),
[Z3](https://github.com/Z3Prover/z3), [Lean](https://lean-lang.org/), and
[Cloudflare's documented duplicate handling](https://developers.cloudflare.com/workflows/examples/trigger-from-webhook/).
