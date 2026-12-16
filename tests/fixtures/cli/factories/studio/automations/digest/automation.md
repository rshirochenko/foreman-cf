---
stage: draft
triggers:
  - provider: schedule
    event: cron_fired
    schedule: {name: weekdays, cron: "30 8 * * 1-5"}
  - provider: schedule
    event: cron_fired
    schedule: {name: midweek, cron: "30 8 * * 3"}
  - provider: schedule
    event: cron_fired
    schedule: {name: weekend, cron: "30 8 * * 7"}
---
Create a short engineering exercise for the test studio.
