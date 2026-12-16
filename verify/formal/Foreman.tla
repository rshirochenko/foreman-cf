------------------------------ MODULE Foreman ------------------------------
EXTENDS Integers, Sequences
CONSTANT Mutant
VARIABLE instances

Jobs == {"hourly", "daily"}
Minutes == 0..2
Keys == Jobs \X Minutes
Stages == 3

\* Abstract predicate, not cron parsing: two distinct schedules overlap at minute 0.
Due(k) == IF k[1] = "hourly" THEN k[2] \in {0, 2} ELSE k[2] = 0

Empty == [phase |-> "idle", started |-> 0, trace |-> <<>>, failedAt |-> 0]
Init == instances = [k \in Keys |-> Empty]

\* The host rejects an existing retained key atomically. A non-matching
\* delivery or suppressed duplicate has no effect (the TLA+ stutter).
Deliver(k) ==
  /\ Due(k)
  /\ \/ instances[k].phase = "idle"
     \/ /\ Mutant = "duplicate"
        /\ instances[k].phase = "running"
        /\ instances[k].started = 1
  /\ instances' =
       [instances EXCEPT ![k].phase = "running", ![k].started = @ + 1]

Step(k, fail) ==
  LET old == instances[k]
      expected == Len(old.trace) + 1
      issued == IF Mutant = "skip" /\ expected = 1 THEN 2 ELSE expected
  IN
    /\ \/ old.phase = "running"
       \/ /\ Mutant = "continueFailure"
          /\ old.phase = "failed"
    /\ expected <= Stages
    /\ instances' =
         [instances EXCEPT ![k].trace = Append(@, issued),
                            ![k].failedAt = IF fail /\ @ = 0 THEN issued ELSE @,
                            ![k].phase = IF fail THEN "failed"
                                         ELSE IF expected = Stages THEN "done"
                                         ELSE "running"]

\* Expiry is abstract: only terminal instances may leave retention.
\* After eviction the same logical key may start again.
Expire(k) ==
  /\ instances[k].phase \in {"done", "failed"}
  /\ instances' = [instances EXCEPT ![k] = Empty]

Next ==
  \E k \in Keys:
    \/ Deliver(k)
    \/ \E fail \in BOOLEAN: Step(k, fail)
    \/ Expire(k)

Spec == Init /\ [][Next]_instances
OnlyDue == \A k \in Keys: instances[k].started > 0 => Due(k)
AtMostOneRetained == \A k \in Keys: instances[k].started <= 1
StageOrder ==
  \A k \in Keys:
    LET row == instances[k]
    IN /\ Len(row.trace) <= Stages
       /\ \A n \in 1..Len(row.trace): row.trace[n] = n
       /\ (row.phase = "done") => Len(row.trace) = Stages
FailureStops ==
  \A k \in Keys:
    LET row == instances[k]
    IN /\ (row.phase = "failed") <=> (row.failedAt > 0)
       /\ row.failedAt > 0 => row.failedAt = Len(row.trace)
=============================================================================
