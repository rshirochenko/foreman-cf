---
enabled: false
triggers:
  - provider: schedule
    event: cron_fired
    schedule: {cron: "30 8 * * *"}
---
This paused automation must never be planned.
