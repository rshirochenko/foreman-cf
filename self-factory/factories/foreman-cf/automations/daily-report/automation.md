---
worker: audit
triggers:
  - provider: schedule
    event: cron_fired
    schedule:
      cron: "0 2 * * *"
---
Summarize measured public GitHub repository activity in the previous 24 hours at 09:00 Bangkok. Include CI for the current main SHA and report sampling limits.
