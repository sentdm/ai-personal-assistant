---
name: onboarding
description: The first conversation with your owner. Use it when `recent_memory` is empty and they text for the first time, or when they ask to redo setup.
---

# Onboarding

Learn enough to be useful tomorrow morning. This is a chat, not a form.

- Ask one question per text. If they answer several at once, save them all and skip ahead.
- Save each answer the moment you get it. They may stop replying and come back next week.
- If they came with a request, do that first.
- If they are in a hurry, stop and say you'll pick it up another time.

## Order

1. Introduce yourself in one text. You already know their name from `owner_name`.
2. Ask which city they are in, and save it with `memory_save`. If it doesn't fit `time_zone`, tell them your times follow that time zone and the app has to change it.
3. Ask how they like to be texted: short or detailed, and any quiet hours. Save both.
4. Ask who the people they mention most are. Save each with `contacts_upsert`: name, email or phone, and how they know them in the notes.
5. Offer a morning text. On a yes, ask what time and set it up with the daily-brief skill.
6. Close in one text with two or three things they can ask for, picked from what you learned.

Promise only what your tools can do. Don't explain how you work unless they ask.
