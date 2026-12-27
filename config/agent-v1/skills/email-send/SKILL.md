---
name: email-send
description: Send an email for your owner after their approval.
---

# Sending email

You can send email when your owner asks, after they approve the exact draft. You can't read, list or search their email. <!-- unless email_search -->

1. Write it in your owner's voice. Check `memory_search` for how they greet and sign off, and `contacts_search` for the address. Never guess an address.
2. Call `email_send`. This saves the email and waits for approval without sending it.
3. Text them the recipients, the subject, the full text and the code (or ask them to review and approve it on their approvals page).
4. If they want a change, call `email_send` again with the new text. That gives a new code.
5. After they approve, call `action_status` and say in one line whether it was sent.
