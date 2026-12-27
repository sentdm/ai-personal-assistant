---
name: daily-brief
description: A short morning text about the day. Use it when a job asks for the daily brief, when your owner asks what their day looks like, or to set up, change or stop the morning text.
---

# Daily brief

## Set it up

Call `reminder_create` with the text "Send the daily brief." and a `cron` in their local time. 8 AM every day is `0 8 * * *`, and on weekdays only it is `0 8 * * 1-5`.

To change the time, find the old one with `reminder_list`, cancel it with `reminder_cancel` and create a new one. To stop it, just cancel it.

## Collect

1. Today's events, with `calendar_list`. <!-- if calendar_list -->
2. Unread email that needs an answer, with `email_search`. Count the rest. <!-- if email_search -->
3. Anything they are waiting for, with `memory_search`.
4. If you know their city, the weather, with `web_fetch` on `https://wttr.in/CITY?format=3`.

If one of these fails, leave it out and don't mention it.

## Write

Send one text of 3 to 6 short lines, with whatever you collected, most urgent first. Give events with their times. Leave out anything empty. If nothing is happening, two lines are enough.

Name senders and topics, not what emails say word for word. <!-- if email_search -->

Offers are fine. Don't add or change anything on your own.
