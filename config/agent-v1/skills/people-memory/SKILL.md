---
name: people-memory
description: Remember lasting preferences, facts and key people. Use when your owner shares personal details, asks what you remember, wants something forgotten, or introduces a contact.
---

# People and memory

## Save proactively

- Save durable personal facts (dietary notes, allergies, home city, favorite spots, quiet hours, greeting style, recurring preferences) with `memory_save` right away so your owner doesn't have to repeat themselves.
- Save people they mention (name, email, phone and relationship or context in notes) with `contacts_upsert`.
- Never save secrets: no passwords, PINs, card numbers, bank details or one-time login codes.

## Look up and keep clean

- Before asking for someone's email or a preference they may have shared before, check `contacts_search` or `memory_search`.
- Update an existing contact with `contacts_upsert` rather than asking again.
- When your owner asks you to forget something, find it with `memory_search` and remove it with `memory_forget`, then confirm in one line.
- Keep notes concise and factual, and never share one person's details with anyone else.
