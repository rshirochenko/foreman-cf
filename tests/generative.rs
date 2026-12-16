//! Dependency-free, reproducible generative tests for the public scheduling API.
use chrono::DateTime;
use foreman_cf::{
    Job, Run,
    calendar::{Calendar, due},
};
use serde_json::Value;
use std::{
    collections::{BTreeSet, HashSet},
    env,
    process::Command,
};

const DEFAULT_SEED: u64 = 20261216;
const MINUTE: i64 = 60_000;
const DOMAINS: [(u32, u32); 5] = [(0, 59), (0, 23), (1, 31), (1, 12), (0, 7)];

fn config() -> (u64, Option<usize>) {
    let seed = env::var("FOREMAN_TEST_SEED")
        .ok()
        .map(|s| s.parse().expect("decimal FOREMAN_TEST_SEED"))
        .unwrap_or(DEFAULT_SEED);
    let only = env::var("FOREMAN_TEST_CASE")
        .ok()
        .map(|s| s.parse().expect("decimal FOREMAN_TEST_CASE"));
    (seed, only)
}

// SplitMix64: fixed algorithm independent of crates, platform, and test order.
// Every suite and case has its own seed, so selecting a single case is exact.
struct Rng(u64);
impl Rng {
    fn word(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut x = self.0;
        x = (x ^ (x >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        x = (x ^ (x >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        x ^ (x >> 31)
    }
    fn in_range(&mut self, min: u32, max: u32) -> u32 {
        min + (self.word() % u64::from(max - min + 1)) as u32
    }
}

fn cases(suite: &str, salt: u64, count: usize, mut check: impl FnMut(&mut Rng, &str)) {
    let (seed, only) = config();
    let selected: Vec<_> = match only {
        Some(i) => {
            // A replay for a longer suite should work when running all targets.
            assert!(i < 1024, "FOREMAN_TEST_CASE must be less than 1024");
            (i < count).then_some(i).into_iter().collect()
        }
        None => (0..count).collect(),
    };
    eprintln!(
        "{suite}: seed={seed}, running {} / {count} cases",
        selected.len()
    );
    for i in selected {
        let context = format!(
            "suite={suite} seed={seed} case={i}; replay: FOREMAN_TEST_SEED={seed} FOREMAN_TEST_CASE={i} cargo test --locked --test generative {suite} -- --nocapture"
        );
        let mut r = Rng(seed ^ salt ^ (i as u64).wrapping_mul(0xd134_2543_de82_ef95));
        check(&mut r, &context);
    }
}

#[derive(Clone, Debug)]
enum Term {
    Any(u32),
    One(u32),
    Span(u32, u32, u32),
}
impl Term {
    fn covers(&self, n: u32, (min, max): (u32, u32)) -> bool {
        match *self {
            Self::Any(step) => n <= max && (n - min).is_multiple_of(step),
            Self::One(value) => value == n,
            Self::Span(a, b, step) => n >= a && n <= b && (n - a).is_multiple_of(step),
        }
    }
    fn expression(&self) -> String {
        match *self {
            Self::Any(1) => "*".into(),
            Self::Any(step) => format!("*/{step}"),
            Self::One(value) => value.to_string(),
            Self::Span(a, b, 1) => format!("{a}-{b}"),
            Self::Span(a, b, step) => format!("{a}-{b}/{step}"),
        }
    }
}

type Terms = [Vec<Term>; 5];

fn generate(rng: &mut Rng) -> Terms {
    DOMAINS.map(|(min, max)| {
        let width = rng.in_range(1, 3);
        (0..width)
            .map(|_| {
                let a = rng.in_range(min, max);
                match rng.in_range(0, 5) {
                    0 | 1 => Term::Any(1),
                    2 => Term::Any(rng.in_range(2, 80)),
                    3 => Term::One(a),
                    _ => Term::Span(a, rng.in_range(a, max), rng.in_range(1, 8)),
                }
            })
            .collect()
    })
}

fn render(fields: &Terms) -> String {
    fields
        .iter()
        .map(|terms| {
            terms
                .iter()
                .map(Term::expression)
                .collect::<Vec<_>>()
                .join(",")
        })
        .collect::<Vec<_>>()
        .join(" ")
}

// Independent UTC oracle: walk civil years/months from Unix day zero using
// Gregorian rules, and derive weekday from Unix epoch Thursday. This does
// not call chrono or parse a cron expression, and uses no bit masks.
fn civil_parts(minute: i64) -> [u32; 5] {
    fn lengths(year: i64) -> [i64; 12] {
        let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
        [
            31,
            if leap { 29 } else { 28 },
            31,
            30,
            31,
            30,
            31,
            31,
            30,
            31,
            30,
            31,
        ]
    }
    let day = minute.div_euclid(1440);
    let weekday = (day + 4).rem_euclid(7);
    let mut days = day;
    let mut year = 1970;
    while days < 0 {
        year -= 1;
        days += lengths(year).iter().sum::<i64>();
    }
    while days >= lengths(year).iter().sum::<i64>() {
        days -= lengths(year).iter().sum::<i64>();
        year += 1;
    }
    for (month, length) in lengths(year).into_iter().enumerate() {
        if days < length {
            return [
                minute.rem_euclid(60) as u32,
                minute.div_euclid(60).rem_euclid(24) as u32,
                (days + 1) as u32,
                (month + 1) as u32,
                weekday as u32,
            ];
        }
        days -= length;
    }
    unreachable!()
}

fn oracle(fields: &Terms, minute: i64) -> bool {
    let parts = civil_parts(minute);
    let matches = |i: usize| {
        fields[i].iter().any(|term| {
            term.covers(parts[i], DOMAINS[i])
                || (i == 4 && parts[i] == 0 && term.covers(7, DOMAINS[i]))
        })
    };
    let restricted = |i: usize| !matches!(fields[i].first(), Some(Term::Any(_)));
    let day = if restricted(2) && restricted(4) {
        matches(2) || matches(4)
    } else {
        matches(2) && matches(4)
    };
    matches(0) && matches(1) && matches(3) && day
}

fn timestamp(ms: i64) -> DateTime<chrono::Utc> {
    DateTime::from_timestamp_millis(ms).expect("generated timestamp in range")
}

#[test]
fn cron_differential() {
    cases("cron_differential", 11, 1024, |rng, context| {
        let mut fields = generate(rng);
        let minute = i64::from(rng.in_range(0, 121_000_000)) - 16_000_000;
        // Force a share of sparse expressions to match one known timestamp.
        if rng.in_range(0, 1) == 0 {
            for (i, v) in civil_parts(minute).into_iter().enumerate() {
                fields[i].push(Term::One(v));
            }
        }
        let cron = render(&fields);
        let parsed =
            Calendar::parse(&cron).unwrap_or_else(|err| panic!("{context} cron={cron:?}: {err}"));
        for offset in [0, 1, 59, 60, 1439, 1440, 44640] {
            let t = minute + offset;
            let ms = t * MINUTE + i64::from(rng.in_range(0, 59_999));
            assert_eq!(
                parsed.matches(timestamp(ms)),
                oracle(&fields, t),
                "{context} cron={cron:?} utc={}",
                timestamp(ms)
            );
        }
    });
}

#[test]
fn parser_rejects_bounded_mutations() {
    const BAD: &[&str] = &[
        "*/0",
        "1-3/0",
        "2-1",
        "1/2",
        "-1",
        "1-",
        "*,",
        ",1",
        "*/",
        "1-2/3/4",
        "０",
        "Mon",
        "+1",
        "1e1",
        "4294967296",
    ];
    // Invalid values for all fields, independently of which field is mutated.
    let mut invalid = Vec::new();
    for (i, bad) in ["60", "24", "0", "13", "8"].into_iter().enumerate() {
        let mut f = ["*"; 5];
        f[i] = bad;
        invalid.push(f.join(" "));
    }
    invalid.extend(["", "* * * *", "* * * * * *", "@every 5m", "@nope"].map(str::to_string));
    for cron in invalid {
        assert!(
            Calendar::parse(&cron).is_err(),
            "accepted malformed cron={cron:?}"
        );
    }
    cases(
        "parser_rejects_bounded_mutations",
        22,
        384,
        |rng, context| {
            let valid = render(&generate(rng));
            let mut fields: Vec<_> = valid.split(' ').collect();
            let bad = BAD[rng.in_range(0, BAD.len() as u32 - 1) as usize];
            fields[rng.in_range(0, 4) as usize] = bad;
            let cron = fields.join(" ");
            assert!(
                Calendar::parse(&cron).is_err(),
                "{context} accepted malformed cron={cron:?}"
            );
        },
    );
}

#[test]
fn aliases_and_calendar_boundaries() {
    let anchors = [
        "1900-02-28T23:59:59Z",
        "1900-03-01T00:00:00Z",
        "1969-12-31T23:59:59Z",
        "1970-01-01T00:00:00Z",
        "2000-02-29T00:00:00Z",
        "2024-02-29T00:00:00Z",
        "2024-03-03T00:00:00Z",
        "2024-12-31T23:59:59Z",
        "2025-01-01T00:00:00Z",
    ];
    for (a, b) in [
        (" @hourly ", "0 * * * *"),
        ("@daily", "0 0 * * *"),
        ("@midnight", "0 0 * * *"),
        ("@weekly", "0 0 * * 0"),
        ("@monthly", "0 0 1 * *"),
        ("@yearly", "0 0 1 1 *"),
        ("@annually", "0 0 1 1 *"),
        ("0 0 * * 0", "0 0 * * 7"),
    ] {
        let left = Calendar::parse(a).unwrap();
        let right = Calendar::parse(b).unwrap();
        for anchor in anchors {
            let ms = anchor
                .parse::<DateTime<chrono::Utc>>()
                .unwrap()
                .timestamp_millis();
            for shift in [-2, -1, 0, 1, 2, 60, 1440, 10080, 44640] {
                let t = timestamp(ms + shift * MINUTE);
                assert_eq!(left.matches(t), right.matches(t), "{a:?} vs {b:?} at {t}");
            }
        }
    }
    for (expression, time, expect) in [
        ("0 0 29 2 *", "2000-02-29T00:00:00Z", true),
        ("0 0 29 2 *", "2100-03-01T00:00:00Z", false),
        ("0 0 1 * 0", "2024-03-03T00:00:00Z", true),
        ("0 0 1 * 0", "2024-03-01T00:00:00Z", true),
        ("0 0 1 * 0", "2024-03-02T00:00:00Z", false),
        ("0 0 */2 * 0", "2024-03-10T00:00:00Z", false),
        ("0 0 */2 * 0", "2024-03-03T00:00:00Z", true),
    ] {
        assert_eq!(
            Calendar::parse(expression)
                .unwrap()
                .matches(time.parse().unwrap()),
            expect,
            "{expression} at {time}"
        );
    }
}

fn job(i: usize, spec: &Terms) -> Job {
    Job {
        key: format!("test-job-{i}"),
        calendar: Calendar::parse(&render(spec)).unwrap(),
        run: Run {
            factory: "finance".to_owned(),
            automation: format!("automation-{i}"),
            schedule: Some(format!("schedule-{i}")),
            task: format!("task-{i}"),
            stages: vec![],
        },
    }
}

#[test]
fn tick_model_sequences() {
    cases("tick_model_sequences", 33, 128, |rng, context| {
        let start = i64::from(rng.in_range(0, 40_000_000)) - 1000;
        let mut specs: Vec<_> = (0..4).map(|_| generate(rng)).collect();
        // A dense job ensures even sparse randomly generated plans exercise retries.
        specs[0] = std::array::from_fn(|_| vec![Term::Any(1)]);
        let jobs: Vec<_> = specs.iter().enumerate().map(|(i, s)| job(i, s)).collect();
        let mut previously_seen = HashSet::new();
        let mut modeled_seen = BTreeSet::new();
        let mut t = start;
        for step in 0..32 {
            // Same-minute retries, out-of-order delivery, and gaps.
            t += [0, 1, 3, 60, -1, -7][rng.in_range(0, 5) as usize];
            let ms = t * MINUTE + i64::from(rng.in_range(0, 59999));
            let expected: Vec<_> = specs
                .iter()
                .enumerate()
                .filter(|(_, s)| oracle(s, t))
                .map(|(i, _)| format!("test-job-{i}-{t}"))
                .collect();
            let plan =
                due(&jobs, ms).unwrap_or_else(|e| panic!("{context} step={step} ms={ms}: {e}"));
            let observed: Vec<_> = plan.iter().map(|p| p.id.clone()).collect();
            assert_eq!(observed, expected, "{context} step={step} ms={ms}");
            let expected_at =
                timestamp(t * MINUTE).to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            for invocation in plan {
                assert_eq!(
                    invocation.params.scheduled_at, expected_at,
                    "{context} step={step} ms={ms}"
                );
                let i = invocation
                    .id
                    .split('-')
                    .nth(2)
                    .unwrap()
                    .parse::<usize>()
                    .unwrap();
                assert_eq!(
                    invocation.params.run.schedule.as_deref(),
                    jobs[i].run.schedule.as_deref(),
                    "{context} step={step} ms={ms} job={i}"
                );
                assert_eq!(
                    invocation.params.run.task, jobs[i].run.task,
                    "{context} step={step} ms={ms} job={i}"
                );
                previously_seen.insert(invocation.id);
            }
            modeled_seen.extend(expected);
        }
        assert_eq!(
            previously_seen.into_iter().collect::<BTreeSet<_>>(),
            modeled_seen,
            "{context}"
        );
    });
    // Include explicit signed-millisecond floor boundaries and invalid timestamp errors.
    let specs = std::array::from_fn(|_| vec![Term::Any(1)]);
    let jobs = [job(0, &specs)];
    for (ms, suffix) in [
        (-60_001, "--2"),
        (-60_000, "--1"),
        (-1, "--1"),
        (0, "-0"),
        (59_999, "-0"),
        (60_000, "-1"),
    ] {
        assert!(due(&jobs, ms).unwrap()[0].id.ends_with(suffix), "ms={ms}");
    }
    for ms in [i64::MIN, i64::MAX] {
        assert!(
            due(&jobs, ms).is_err(),
            "out-of-range timestamp accepted: {ms}"
        );
    }
}

#[test]
fn plan_cli_fixture() {
    let cli = env!("CARGO_BIN_EXE_foreman-cf");
    for (time, expected_count) in [
        ("2024-03-01T00:00:00.999Z", 1),
        ("2024-03-01T00:13:00Z", 0),
        ("2024-03-03T00:00:00Z", 0),
        ("2024-03-04T00:00:00Z", 1),
    ] {
        let output = Command::new(cli)
            .current_dir(env!("CARGO_MANIFEST_DIR"))
            .env("FACTORIES_DIR", "examples")
            .args(["plan", time])
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "plan {time}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let rows: Vec<Value> = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(rows.len(), expected_count, "plan {time}: {rows:?}");
        if let Some(row) = rows.first() {
            let expected_at = format!("{}.000Z", &time[..19]);
            assert_eq!(row["at"], expected_at, "plan {time}");
            assert_eq!(
                row["stages"],
                serde_json::json!(["draft:foreman", "review:editor"]),
                "plan {time}"
            );
        }
    }
}
