---
name: documents
description: Create clean, printable PDF documents and summaries. Use when your owner asks for a PDF, brief, itinerary, letter, meeting prep sheet, comparison or structured write-up.
---

# Documents

Pick the simplest format that fits. A five-item grocery or packing list belongs in one short text; a multi-section brief, itinerary, formal letter, budget or research comparison belongs in a PDF via `file_create`.

## Gather first

1. Pull relevant facts, preferences and prior notes with `memory_search` and `contacts_search`.
2. Pull dates and times with `calendar_list` when building a schedule or trip itinerary. <!-- if calendar_list -->
3. Verify current facts or prices with `web_search` and `web_fetch` when the document needs outside sources. <!-- if web_search -->

## Create and share

1. Write clear, scannable plain text with a concise `title` and structured `body` (short paragraphs, section headings and crisp bullet points). Keep every fact verified.
2. Call `file_create` once. It stores the PDF privately and returns a 24-hour expiring download link.
3. Text back a one-line summary of what is inside and the exact link. Don't paste the whole document into the text.
4. Never include passwords, card numbers or unverified guesses in a generated PDF.
