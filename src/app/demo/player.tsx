"use client";

import { useRef, useState, useTransition, type FormEvent } from "react";
import { Message, Phone } from "@/components/phone";
import { sourceOf } from "@/components/site";
import { reply } from "./actions";
import type { CalendarRow, Entry, Scene, Tone } from "./scenes";

/** How far apart the parts of a conversation appear. Reduced motion shows them at once. */
const BEAT_MS = 280;

type Played = Entry & { id: number; delayMs: number };

function play(entries: Entry[], firstId: number, afterMs = 0): Played[] {
  return entries.map((entry, i) => ({
    ...entry,
    id: firstId + i,
    delayMs: afterMs + i * BEAT_MS,
  }));
}

const NAMES = {
  owner: "Maya",
  assistant: "Assistant",
  stranger: "Stranger",
} as const;

export function Player({ scene }: { scene: Scene }) {
  const [entries, setEntries] = useState(() => play(scene.opening, 0));
  const [calendar, setCalendar] = useState(scene.calendar);
  const [over, setOver] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const field = useRef<HTMLInputElement>(null);
  const { next } = scene;
  const self = scene.slug === "a-stranger-texts" ? "stranger" : "owner";

  function go(text: string | null) {
    setProblem(null);
    startTransition(async () => {
      const ending = await reply(scene.slug, text).catch(() => undefined);
      if (!ending) {
        setProblem("That didn’t go through. Check your connection and retry.");
        return;
      }
      setEntries((seen) => [
        // A quick reply can come before these have all appeared. Show them now.
        ...seen.map((entry) => ({ ...entry, delayMs: 0 })),
        ...(text === null
          ? []
          : play([{ kind: "message", from: self, text }], seen.length)),
        ...play(ending.entries, seen.length + 1, text === null ? 0 : BEAT_MS),
      ]);
      if (ending.calendar) setCalendar(ending.calendar);
      setOver(ending.final);
      if (field.current) field.current.value = "";
    });
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    const text = field.current?.value.trim();
    if (text) go(text);
    else field.current?.focus();
  }

  function restart() {
    setEntries(play(scene.opening, entries.length));
    setCalendar(scene.calendar);
    setOver(false);
    setProblem(null);
  }

  const messages = entries.filter((entry) => entry.kind === "message");
  const steps = entries.filter((entry) => entry.kind === "step");
  const onCall = messages.some((entry) => entry.spoken);

  return (
    <div className="grid items-start gap-8 lg:grid-cols-[minmax(0,25rem)_minmax(0,1fr)] lg:gap-14">
      <Phone
        contact="Assistant"
        detail={onCall ? "On a call and texting" : "(212) 555-0100"}
        className="mx-auto h-[36rem] w-full max-w-[25rem]"
        footer={
          <div className="border-t border-sent-border bg-sent-card p-3">
            {over ? (
              <button type="button" onClick={restart} className="btn w-full">
                Start Over
              </button>
            ) : next.kind === "skip" ? (
              <button
                type="button"
                disabled={pending}
                onClick={() => go(null)}
                className="btn btn-primary w-full"
              >
                {pending ? "Skipping…" : next.label}
              </button>
            ) : (
              <form onSubmit={submit} className="space-y-2.5">
                <div className="flex flex-wrap gap-1.5">
                  {next.suggestions.map((text) => (
                    <button
                      key={text}
                      type="button"
                      disabled={pending}
                      onClick={() => go(text)}
                      className="chip"
                    >
                      {text}
                    </button>
                  ))}
                </div>
                <div className="flex gap-2">
                  <label htmlFor="demo-reply" className="visually-hidden">
                    {scene.as}
                  </label>
                  <input
                    ref={field}
                    id="demo-reply"
                    name="reply"
                    type="text"
                    maxLength={200}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={`${scene.as}…`}
                    className="sent-input min-w-0 flex-1 rounded-full border px-4 text-base sm:text-sm"
                  />
                  <button
                    type="submit"
                    disabled={pending}
                    className="btn btn-primary rounded-full"
                  >
                    {pending ? "Sending…" : "Send"}
                  </button>
                </div>
              </form>
            )}
            {problem && (
              <p role="alert" className="mt-2 text-sm text-sent-danger">
                {problem}
              </p>
            )}
          </div>
        }
      >
        {/* Reversed, so the browser keeps the newest message in view by itself. */}
        <div
          tabIndex={0}
          role="log"
          aria-label="Conversation"
          className="flex flex-1 flex-col-reverse overflow-y-auto overscroll-contain px-4 py-4"
        >
          <div className="flex flex-col gap-2.5">
            {messages.map((entry) => (
              <Message
                key={entry.id}
                mine={entry.from === self}
                speaker={NAMES[entry.from]}
                spoken={entry.spoken}
                className="appear"
                style={{ animationDelay: `${entry.delayMs}ms` }}
              >
                {entry.text}
              </Message>
            ))}
          </div>
        </div>
      </Phone>

      <div className="min-w-0 space-y-8">
        <section aria-labelledby="behind">
          <h2 id="behind" className="text-lg font-semibold text-sent-fg">
            Behind the Scenes
          </h2>
          <ol role="log" aria-labelledby="behind" className="mt-4">
            {steps.map((entry) => (
              <Step key={entry.id} entry={entry} />
            ))}
          </ol>
        </section>
        {calendar && <Calendar rows={calendar} />}
      </div>
    </div>
  );
}

const MARKS: Record<Tone, { look: string; mark: string; label: string }> = {
  ok: { look: "bg-sent-ok text-sent-bg", mark: "✓", label: "Allowed" },
  wait: { look: "bg-sent-wait text-sent-bg", mark: "?", label: "Waiting" },
  stop: { look: "bg-sent-danger text-sent-bg", mark: "×", label: "Blocked" },
  info: { look: "bg-sent-muted-fg text-sent-bg", mark: "i", label: "Note" },
};

function Step({ entry }: { entry: Extract<Played, { kind: "step" }> }) {
  const { look, mark, label } = MARKS[entry.tone];
  const source = sourceOf(entry.file);
  return (
    <li
      style={{ animationDelay: `${entry.delayMs}ms` }}
      className="step appear relative flex gap-3.5 pb-6 last:pb-0"
    >
      <span
        role="img"
        aria-label={label}
        className={`relative z-10 grid size-5 shrink-0 place-items-center rounded-full text-xs leading-none font-bold ${look}`}
      >
        {mark}
      </span>
      <div className="min-w-0 space-y-0.5">
        <h3 className="text-[15px] leading-5 font-medium break-words text-sent-fg">
          {entry.title}
        </h3>
        <p className="max-w-prose text-sm leading-relaxed text-pretty text-sent-muted-fg">
          {entry.detail}
        </p>
        {source && (
          <a
            href={source}
            target="_blank"
            rel="noopener noreferrer"
            translate="no"
            className="link inline-block py-0.5 font-mono text-xs break-all"
          >
            {entry.file}
          </a>
        )}
      </div>
    </li>
  );
}

function Calendar({ rows }: { rows: CalendarRow[] }) {
  return (
    <section aria-labelledby="calendar">
      <h2 id="calendar" className="text-lg font-semibold text-sent-fg">
        Maya’s Calendar
      </h2>
      <ul className="mt-3 divide-y divide-sent-border border-y border-sent-border">
        {rows.map((row) => (
          <li
            key={row.title}
            className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 py-3 text-sm"
          >
            <span className="font-medium text-sent-fg">{row.title}</span>
            <span className="text-sent-muted-fg tabular-nums">
              {row.when}
              {row.note && (
                <span
                  className={
                    row.changed ? "font-medium text-sent-ok" : undefined
                  }
                >
                  {" · "}
                  {row.note}
                </span>
              )}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
