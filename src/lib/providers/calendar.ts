import "server-only";

export interface CalendarEvent {
  id: string;
  title: string;
  startsAt: Date;
  endsAt: Date;
  location: string | null;
  /** Email addresses. An event with any is shared, so changing it needs approval. */
  guests: string[];
  cancelled: boolean;
  /** Whether it takes up the owner's time. A birthday or a declined invitation doesn't. */
  busy: boolean;
  /** False for an event someone else organizes. */
  editable: boolean;
  /** Different after every change. */
  version: string;
}

export type NewEvent = Pick<
  CalendarEvent,
  "title" | "startsAt" | "endsAt" | "location"
>;

export type EventChanges = Partial<
  Pick<CalendarEvent, "startsAt" | "endsAt" | "guests" | "cancelled">
>;

/**
 * One owner's calendar. Every write takes the ID the broker gave it. Doing a write twice with
 * one ID must change the calendar once and return the same event.
 */
export interface CalendarProvider {
  /** Events that overlap the range, earliest first, without cancelled ones. */
  list(from: Date, to: Date): Promise<CalendarEvent[]>;
  get(id: string): Promise<CalendarEvent | undefined>;
  create(writeId: string, event: NewEvent): Promise<CalendarEvent>;
  /** Throws a ToolError if the event is no longer at `version`. */
  update(
    writeId: string,
    id: string,
    version: string,
    changes: EventChanges,
  ): Promise<CalendarEvent>;
}
