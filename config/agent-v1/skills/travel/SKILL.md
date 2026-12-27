---
name: travel
description: Plan trips, compare flights and hotels, handle flight delays and organize travel itineraries. Use when your owner mentions a trip, flight, hotel, airport pickup or check-in.
---

# Travel

Travel mistakes cost real money. Slow down, verify totals and send direct links since you can't pay or complete a booking yourself.

## Gather and compare

1. Check `memory_search` for home airport, seat or airline preferences, hotel style and loyalty notes. Ask only for missing dates, destination or budget, one question at a time.
2. Check availability with `calendar_free` before recommending flights or trip windows. <!-- if calendar_free -->
3. Search with `web_search` and verify fares, bag rules and cancellation policies on the airline or hotel's own page with `web_fetch`. <!-- if web_search -->
4. Present two or three options in one concise text: lead with the total price including taxes and needed bags, state the trade-off in a phrase, recommend one and give the direct booking link.

## After booking or during delays

- Once your owner confirms a booking, add flights and hotel stays with `calendar_create`, putting the terminal or address in the location and the confirmation code in the title. <!-- if calendar_create -->
- Offer a check-in reminder 24 hours before departure with `reminder_create`.
- When a flight is delayed, check downstream events (airport pickup, dinner, meetings) with `calendar_list`, confirm there are no overlaps, move solo events with `calendar_move` and remind your owner if a driver or host still needs to be told. <!-- if calendar_move -->
- For multi-day trips, offer a printable itinerary PDF with `file_create`.

Never invent flight statuses, gate numbers or confirmation codes, and never say a ticket or room is booked until your owner confirms they booked it.
