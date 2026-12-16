---
stage: draft
triggers:
  - provider: schedule
    event: cron_fired
    schedule:
      name: morning
      cron: "0 0 * * 1-5"
---
Prepare a backend engineering exercise about reliability or latency.
