import "server-only";
import type { Tool } from "@/lib/mcp/registry";
import type { Providers } from "@/lib/providers";
import { actionStatus, actionUndo } from "./actions";
import {
  calendarCancel,
  calendarCreate,
  calendarFree,
  calendarInvite,
  calendarList,
  calendarMove,
} from "./calendar";
import { contactsSearch, contactsUpsert } from "./contacts";
import { emailRead, emailSearch, emailSend } from "./email";
import { fileCreate } from "./files";
import { memoryForget, memorySave, memorySearch } from "./memory";
import { reminderCancel, reminderCreate, reminderList } from "./reminders";
import { webFetch, webSearch } from "./web";

/** Every tool there is. The isolation tests run over this list. */
export const TOOLS: ReadonlyMap<string, Tool> = new Map(
  [
    ...[memorySave, memorySearch, memoryForget],
    ...[contactsSearch, contactsUpsert],
    ...[calendarList, calendarFree, calendarCreate],
    ...[calendarMove, calendarCancel, calendarInvite],
    ...[emailSearch, emailRead, emailSend],
    ...[actionStatus, actionUndo],
    ...[reminderCreate, reminderList, reminderCancel],
    ...[fileCreate],
    ...[webSearch, webFetch],
  ].map((tool) => [tool.name, tool]),
);

/** The tools whose services are all there. The agent never hears of the others. */
export function toolsFor(
  providers: Providers,
  tools: ReadonlyMap<string, Tool> = TOOLS,
): ReadonlyMap<string, Tool> {
  return new Map(
    [...tools].filter(([, { needs }]) => !needs || providers[needs]),
  );
}
