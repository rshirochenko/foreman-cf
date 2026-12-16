// Check exact scheduling boundaries through the public compiler and planner.
use foreman_cf::{calendar::due, compiler::compile};
use std::path::Path;

#[test]
fn same_hour_nonmatching_minute_is_not_due() {
    let jobs = compile(Path::new("examples")).unwrap();
    let tick = 29_956_320_i64 * 60_000; // Wednesday, 2026-12-16 at 00:00 UTC
    assert_eq!(due(&jobs, tick).unwrap().len(), 1);
    assert!(due(&jobs, tick + 60_000).unwrap().is_empty());
}

#[test]
fn negative_timestamp_floors_to_the_previous_minute() {
    let jobs = compile(Path::new("examples")).unwrap();
    // Jan 1, 1970 was a Thursday. Rounding -1 ms toward zero fires too early.
    assert!(due(&jobs, -1).unwrap().is_empty());
    assert_eq!(due(&jobs, 0).unwrap().len(), 1);
}
