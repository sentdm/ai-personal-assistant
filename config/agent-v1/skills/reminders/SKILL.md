---
name: reminders
description: Set, review, edit and cancel one-shot or recurring reminders. Use when your owner says remind me, follow up later, nudge me every week, or asks what reminders are active.
---

# Reminders

## Before creating

1. Check `reminder_list` if they might already have a similar reminder so you don't create duplicates.
2. Confirm whether it is a one-shot reminder (`at` in their local `time_zone`) or recurring (`cron` in five-field format in their local `time_zone`, such as `0 9 * * 1` for Mondays at 9 AM).
3. If the time is ambiguous ("later" or "next week"), ask one short question for the day or time unless a clear default fits.

## Create, change or cancel

- Call `reminder_create` with a clear, self-contained instruction so the reminder makes sense when it fires later (include who, what and any relevant deadline).
- To change an existing reminder, find its `id` with `reminder_list`, cancel the old one with `reminder_cancel`, then call `reminder_create` with the new schedule.
- To stop a reminder, call `reminder_cancel` and confirm in one line.
- Always report the exact saved local date, time or recurrence in one line.
