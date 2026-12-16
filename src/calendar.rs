use anyhow::{Context, Result, ensure};
use chrono::{DateTime, Datelike, SecondsFormat, Timelike, Utc};
use serde::{Deserialize, Serialize};

use crate::{Invocation, Job, Params};

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Calendar {
    minutes: u64,
    hours: u32,
    days: u32,
    months: u16,
    weekdays: u8,
    either_day: bool,
}

// Decimal cron with five UTC fields. A bitfield avoids per-tick allocation.
impl Calendar {
    pub fn parse(expression: &str) -> Result<Self> {
        let expression = match expression.trim() {
            "@hourly" => "0 * * * *",
            "@daily" | "@midnight" => "0 0 * * *",
            "@weekly" => "0 0 * * 0",
            "@monthly" => "0 0 1 * *",
            "@annually" | "@yearly" => "0 0 1 1 *",
            other => other,
        };
        let fields: Vec<_> = expression.split_whitespace().collect();
        ensure!(
            fields.len() == 5,
            "Expected five UTC cron fields: {expression}"
        );
        let weekday = expand(fields[4], 0, 7)?;
        Ok(Self {
            minutes: expand(fields[0], 0, 59)?,
            hours: expand(fields[1], 0, 23)? as u32,
            days: expand(fields[2], 1, 31)? as u32,
            months: expand(fields[3], 1, 12)? as u16,
            weekdays: ((weekday & 0x7f) | ((weekday >> 7) & 1)) as u8,
            either_day: !fields[2].starts_with('*') && !fields[4].starts_with('*'),
        })
    }

    pub fn matches(&self, time: DateTime<Utc>) -> bool {
        let day = self.days & (1 << time.day()) != 0;
        let weekday = self.weekdays & (1 << time.weekday().num_days_from_sunday()) != 0;
        self.minutes & (1 << time.minute()) != 0
            && self.hours & (1 << time.hour()) != 0
            && self.months & (1 << time.month()) != 0
            && if self.either_day {
                day || weekday
            } else {
                day && weekday
            }
    }
}

fn expand(field: &str, min: u32, max: u32) -> Result<u64> {
    fn decimal(s: &str) -> Result<u32> {
        ensure!(
            !s.is_empty() && s.bytes().all(|c| c.is_ascii_digit()),
            "Expected a number: {s}"
        );
        Ok(s.parse()?)
    }

    let mut out = 0;
    for token in field.split(',') {
        let (range, step) = match token.split_once('/') {
            Some((r, s)) => {
                ensure!(
                    r == "*" || r.contains('-'),
                    "Step needs a wildcard or range: {token}"
                );
                (r, decimal(s)?)
            }
            None => (token, 1),
        };
        let (start, end) = if range == "*" {
            (min, max)
        } else if let Some((a, b)) = range.split_once('-') {
            (decimal(a)?, decimal(b)?)
        } else {
            let value = decimal(range)?;
            (value, value)
        };
        ensure!(
            start >= min && end <= max && start <= end && step > 0,
            "Invalid cron range or step: {field}"
        );
        for n in (start..=end).step_by(step as usize) {
            out |= 1 << n;
        }
    }
    Ok(out)
}

pub fn due(jobs: &[Job], scheduled_time_ms: i64) -> Result<Vec<Invocation>> {
    let minute = scheduled_time_ms.div_euclid(60_000);
    let date = DateTime::<Utc>::from_timestamp_millis(
        minute
            .checked_mul(60_000)
            .context("Scheduled time overflow")?,
    )
    .context("Invalid scheduled time")?;
    let date_text = date.to_rfc3339_opts(SecondsFormat::Millis, true);
    Ok(jobs
        .iter()
        .filter(|job| job.calendar.matches(date))
        .map(|job| Invocation {
            id: format!("{}-{minute}", job.key),
            params: Params {
                run: job.run.clone(),
                scheduled_at: date_text.clone(),
            },
        })
        .collect())
}
