import type { CSSProperties, ReactNode } from "react";
import { SentMark } from "./sent-mark";

/** A phone showing one conversation. `children` are the messages, oldest first. */
export function Phone({
  contact,
  detail,
  children,
  footer,
  className = "",
}: {
  contact: string;
  detail: string;
  children: ReactNode;
  footer?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={`phone flex min-w-0 flex-col overflow-hidden rounded-[2rem] border border-sent-line-strong bg-sent-bg ${className}`}
    >
      <div className="flex items-center gap-3 border-b border-sent-border bg-sent-card px-5 py-3.5">
        <span className="grid size-9 shrink-0 place-items-center rounded-full bg-sent-fg text-sent-bg">
          <SentMark className="size-4" />
        </span>
        <div className="min-w-0">
          <p className="truncate text-sm font-semibold text-sent-fg">
            {contact}
          </p>
          <p className="truncate text-xs text-sent-muted-fg tabular-nums">
            {detail}
          </p>
        </div>
      </div>
      {children}
      {footer}
    </div>
  );
}

/**
 * One message. `mine` is the side of whoever holds the phone. `spoken` is something said on a
 * call instead of texted.
 */
export function Message({
  mine,
  speaker,
  spoken,
  style,
  className = "",
  children,
}: {
  mine: boolean;
  speaker: string;
  spoken?: boolean;
  style?: CSSProperties;
  className?: string;
  children: ReactNode;
}) {
  const look = spoken
    ? "border border-dashed border-sent-line-strong bg-transparent text-sent-fg"
    : mine
      ? "bg-sent-accent text-sent-accent-fg"
      : "bg-sent-muted text-sent-fg";
  return (
    <div
      style={style}
      className={`flex max-w-[86%] flex-col gap-1 ${mine ? "items-end self-end" : "items-start self-start"} ${className}`}
    >
      <p
        className={`rounded-[1.15rem] px-3.5 py-2 text-[15px] leading-snug break-words ${mine ? "rounded-br-md" : "rounded-bl-md"} ${look}`}
      >
        <span className="visually-hidden">
          {speaker}
          {spoken ? " says: " : ": "}
        </span>
        {children}
      </p>
      {spoken && (
        <span aria-hidden="true" className="px-1 text-xs text-sent-muted-fg">
          {speaker}, on the call
        </span>
      )}
    </div>
  );
}
