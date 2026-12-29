---
worker: audit
triggers:
  - provider: schedule
    event: cron_fired
    schedule:
      cron: "*/30 * * * *"
---
Check the latest push-triggered CI run for the exact current main SHA. Report only status, SHA and numeric run ID.
