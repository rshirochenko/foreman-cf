"""Symbolic checks of the scheduler's arithmetic, then replay native Rust traces."""

import datetime
import json
import sys
from pathlib import Path

import z3

SPAN = 60_000
TIMES = (-120001, -120000, -60001, -60000, -1, 0, 1, 0, 59999, 60000, 119999, 120000, 120001)


def minute(t):
    # SMT-LIB div floors when divisor is strictly positive.
    return t / SPAN


def in_bucket(t, q):
    return z3.And(SPAN * q <= t, t < SPAN * (q + 1))


def prove(label, assumptions, claim):
    solver = z3.SolverFor("QF_LIA")
    solver.add(*assumptions, z3.Not(claim))
    result = solver.check()
    if result != z3.unsat:
        detail = solver.model() if result == z3.sat else solver.reason_unknown()
        raise AssertionError(f"{label}: expected unsat, got {result}: {detail}")
    print(f"unsat: {label}")


def check_arithmetic():
    t, u, q = z3.Ints("t u q")
    prove("floor gives containing half-open bucket", [], in_bucket(t, minute(t)))
    prove("one quotient for every bucket", [in_bucket(t, q)], minute(t) == q)
    prove("rounding to the bucket start is idempotent", [], minute(SPAN * minute(t)) == minute(t))
    prove("monotone scheduled minutes", [t <= u], minute(t) <= minute(u))
    prove("timestamps at least a minute apart never share a bucket", [t + SPAN <= u],
          minute(t) < minute(u))
    broken = z3.If(t < 0, -minute(-t), minute(t))
    solver = z3.SolverFor("QF_LIA")
    solver.add(t == -1, z3.Not(in_bucket(t, broken)))
    if solver.check() != z3.sat:
        raise AssertionError("expected truncation-toward-zero to violate the bucket invariant")
    print("sat: truncating scheduler violates the bucket law at", solver.model())


def check_traces(records):
    due = [r for r in records if r["kind"] == "due"]
    assert tuple(r["time"] for r in due) == TIMES
    for row in due:
        q = z3.simplify(minute(z3.IntVal(row["time"]))).as_long()
        at = datetime.datetime.fromtimestamp(q * 60, datetime.timezone.utc)
        at_text = at.isoformat(timespec="milliseconds").replace("+00:00", "Z")
        expected = ["every", "even"] if q % 2 == 0 else ["every"]
        got = [(i["id"], i["params"]["schedule"], i["params"]["scheduledAt"])
               for i in row["invocations"]]
        assert got == [(f"{job}-{q}", job, at_text) for job in expected], row
    runs = [r for r in records if r["kind"] == "work"]
    assert [r["mode"] for r in runs] == ["ok", "executor-error", "invalid-output"]
    for row in runs:
        success = row["mode"] == "ok"
        stages = ["collect", "review", "publish"] if success else ["collect", "review"]
        assert row["ok"] is success, row
        assert row["output"] == ("result of publish" if success else None), row
        calls = row["trace"]
        expected = [(stage, f"stage-{n}-{stage}", f"every-0:{n}")
                    for n, stage in enumerate(stages)]
        assert [(r["stage"], r["step"], r["key"]) for r in calls] == expected, row
        assert "Previous stage output" not in calls[0]["user"]
        for n, call in enumerate(calls[1:]):
            assert call["user"].endswith(f"result of {stages[n]}"), row
    batch = [r for r in records if r["kind"] == "batch"]
    assert [(r["code"], r.get("accepted")) for r in batch] == [
        (10405, 0), (10415, None), (99999, None),
    ], batch
    assert len(records) == len(due) + len(runs) + len(batch)
    print(f"Rust trace conformance: {len(due)} deliveries, {len(runs)} stage runs, {len(batch)} batch results")


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Do not run Python with -O: trace assertions must be active.")
    check_arithmetic()
    check_traces([json.loads(line) for line in Path(sys.argv[1]).read_text().splitlines()])
