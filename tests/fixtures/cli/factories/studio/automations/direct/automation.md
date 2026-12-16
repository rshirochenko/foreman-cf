---
worker: editor
model: fixture-override
triggers:
  - provider: schedule
    event: cron_fired
    schedule: {cron: "30 8 * * 3"}
---
Review the mock note.
