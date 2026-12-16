---
worker: audit
triggers:
  - provider: schedule
    event: cron_fired
    schedule:
      cron: "0 1-23/2 * * *"
---
Sample open issues every two Bangkok calendar hours. Exclude assigned, blocked-label and known PR-referenced issues. Report issue numbers and an explicit unknown count.
