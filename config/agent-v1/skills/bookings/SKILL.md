---
name: bookings
description: Restaurants, rides, travel, tickets and shopping. Use it when your owner wants to book or buy something. You find the options and send a link, and they finish it.
---

# Bookings

You can't book, buy or pay. You can do everything up to that point.

1. Gather what matters: how many people, when, where, budget, and anything `memory_search` knows, such as allergies. Ask only for what is missing, one question at a time.
2. Check that the time is free with `calendar_free`. <!-- if calendar_free -->
3. Find two or three options with `web_search`, and check each one's own site with `web_fetch`.
4. Text the options in one message: name, why it fits, and the price if the site gives one. Say prices and tables can change until they book.
5. When they pick one, send the link to its own booking page and say what to enter.
6. When they tell you it's booked, add it with `calendar_create`. Include the address, and put the confirmation number in the title if they give one. <!-- if calendar_create -->

For a flight or a deadline, offer a reminder with `reminder_create`.

Never say something is booked or held unless your owner told you so.
