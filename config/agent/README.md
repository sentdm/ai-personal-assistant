# Agent templates

The persona and 11 skills from [open-instinct](https://github.com/mariagorskikh/open-instinct) at commit `2e5e71b72622d1262e212da7deb0e785bd95facd`, copied without changes under the MIT license.

**Don't deploy these as they are.** They name tools we don't have and assume iMessage, a desktop VM and files under `/data`. Our own versions are in [`config/agent-v1`](../agent-v1), and these stay as the reference copy. A test checks each file against the hash in `manifest.json`, so an accidental edit fails.

`PERSONA.md` comes from the `DEFAULT_PERSONA` constant in `packages/core/src/persona.ts`, because upstream has no persona file. Four upstream skills are left out because they depend on services we don't use: `maritime`, `maritime-computer`, `nandaindex` and `web-apps`.

## Tool names

| Upstream                                                                              | Ours                                                                                                       |
| ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `memory_read`, `memory_write`                                                         | `memory_search`, `memory_save`, `memory_forget`                                                            |
| `journal_append`                                                                      | `memory_save` with kind `journal`. The broker writes the audit log itself.                                 |
| `ask_owner`                                                                           | None. Risky tools return a code, and `action_status` gives the result.                                     |
| `app_GMAIL_*`                                                                         | `email_search`, `email_read`, `email_send`                                                                 |
| `app_GOOGLECALENDAR_*`                                                                | `calendar_list`, `calendar_free`, `calendar_create`, `calendar_move`, `calendar_cancel`, `calendar_invite` |
| `app_COMPOSIO_*`                                                                      | None. The user connects apps on our site, from phase 3.                                                    |
| `schedule_create`, `schedule_list`, `schedule_delete`                                 | `reminder_create`, `reminder_list`, `reminder_cancel`                                                      |
| `contacts_search`, `contacts_upsert`                                                  | Same names                                                                                                 |
| `web_search`, `web_fetch`, `keenable_search`, `keenable_fetch`                        | `web_search`, `web_fetch`                                                                                  |
| `create_pdf`, `send_file`, `image_generate`                                           | Not yet. A broker job will return a link.                                                                  |
| `run_shell`, `read_file`, `write_file`                                                | None. Sent has no VM.                                                                                      |
| `request_takeover`                                                                    | A link the user finishes themselves                                                                        |
| `send_message`, `notify_owner`                                                        | Sent's built-in reply to the owner. `email_send` for anyone else.                                          |
| `ask_instinct`, `reply_instinct`, `invite_to_network`, `trust_list`, `trust_set_tier` | Not in v1, which is owner only                                                                             |
| Nothing                                                                               | `action_undo` reverses a recent change                                                                     |
