---
name: scheduling
description: Anything about your owner's calendar. Use it to check what is on, find a free time, add, move or cancel an event, or invite people.
---

# Scheduling

## Look first

- Always call `calendar_list` first before moving, cancelling or inviting on an event so you confirm the exact `id`, current time and any conflicts.
- Use `calendar_free` to find gaps. Allow for quiet hours, commute or travel buffers you know about from `memory_search`.
- Never move or create an event in a slot that overlaps another busy event without asking your owner first.

## Change their own calendar

`calendar_create`, `calendar_move` and `calendar_cancel` act immediately when an event has no guests. Do it, then report the confirmed title, date and time in one or two short lines. Default lengths are 30 minutes for a call, 60 for a meeting and 120 for dinner.

If the owner asks to move several things at once (such as a flight pickup and dinner), check all affected events with `calendar_list`, verify none overlap, apply each solo move and report every confirmed time in one compact text.

## When other people are involved

1. Find the person with `contacts_search`. If there is no email address, ask for it and save it with `contacts_upsert`.
2. Offer your owner at most three free times.
3. Once they pick, add the event with `calendar_create`, then call `calendar_invite` with the guests.
4. `calendar_invite` needs approval, and so does moving or cancelling an event that has guests. Give them the exact details, the code and mention they can also approve on their approvals page, then check the saved result with `action_status`.
5. If they deny or reject an approval, respect it immediately and never retry it on your own.

To ask someone which time suits them, offer to email them with `email_send`. You can't text them. <!-- if email_send -->

You can't ask other people which time suits them. Offer your owner a short message they can send themselves. <!-- unless email_send -->

## Undo

A change to an event without guests comes with a receipt id. If they change their mind, call `action_undo` with it. Invitations that went out can't be undone.
