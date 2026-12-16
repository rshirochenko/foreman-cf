import Lean

set_option warningAsError true

namespace Foreman

def minute (timestampMs : Int) : Int :=
  timestampMs / 60000

def inBucket (timestampMs bucket : Int) : Prop :=
  bucket * 60000 ≤ timestampMs ∧ timestampMs < (bucket + 1) * 60000

theorem bucket_iff (t q : Int) : inBucket t q ↔ minute t = q := by
  unfold inBucket minute
  constructor
  · intro h
    omega
  · intro h
    constructor <;> omega

def runKey (job : String) (timestampMs : Int) : String × Int :=
  (job, minute timestampMs)

theorem key_stable_within_bucket (job : String) (t u q : Int)
    (ht : inBucket t q) (hu : inBucket u q) : runKey job t = runKey job u := by
  rw [runKey, runKey, (bucket_iff t q).mp ht, (bucket_iff u q).mp hu]

theorem key_separates_distinct_jobs (a b : String) (t u : Int) (hne : a ≠ b) :
    runKey a t ≠ runKey b u := by
  intro h
  exact hne (congrArg Prod.fst h)

theorem key_separates_minute_apart (a b : String) (t u : Int)
    (gap : t + 60000 ≤ u) : runKey a t ≠ runKey b u := by
  intro h
  have hq : minute t = minute u := congrArg Prod.snd h
  unfold minute at hq
  omega

-- Kernel reduction checks the negative timestamp case that truncation breaks.
example : minute (-1) = -1 := by decide

#print axioms bucket_iff
#print axioms key_stable_within_bucket
#print axioms key_separates_distinct_jobs
#print axioms key_separates_minute_apart

-- Replay the same proved minute definition against actual Rust invocation IDs.
-- The string encoding is checked on the fixture, not proved injective.
def checkDelivery (row : Lean.Json) : Except String Bool := do
  if (← row.getObjValAs? String "kind") != "due" then
    return false
  let timestamp ← row.getObjValAs? Int "time"
  let invocations ← row.getObjValAs? (Array Lean.Json) "invocations"
  let q := minute timestamp
  let jobs := if q % 2 == 0 then #["every", "even"] else #["every"]
  let want := jobs.map fun job =>
    let key := runKey job timestamp
    s!"{key.1}-{key.2}"
  let haveIds ← invocations.mapM (·.getObjValAs? String "id")
  if haveIds != want then
    throw s!"at {timestamp}, wanted {want}, got {haveIds}"
  return true

end Foreman

def main (args : List String) : IO Unit := do
  let [path] := args | throw (IO.userError "expected the Rust JSONL trace path")
  let mut count := 0
  for line in (← IO.FS.readFile path).splitOn "\n" do
    if !line.isEmpty then
      match Lean.Json.parse line >>= Foreman.checkDelivery with
      | .ok delivered => if delivered then count := count + 1
      | .error err => throw (IO.userError err)
  unless count == 13 do
    throw (IO.userError s!"expected 13 deliveries, checked {count}")
  IO.println s!"Lean trace conformance: {count} deliveries"
