---
enabled: false
worker: audit
triggers:
  - provider: schedule
    event: cron_fired
    schedule:
      cron: "5 * * * *"
---
Summarize the preceding hour of aggregate invocations and errors for the fixed coordinator Worker. Do not read logs or use other account data.
