---
worker: audit
triggers:
  - provider: schedule
    event: cron_fired
    schedule:
      cron: "39 * * * *"
---
Summarize open PRs idle for at least 60 minutes, eligible unassigned issues at least three hours old and inactive for at least three hours and CI for the current main SHA. Include optional coordinator aggregate health when configured.
