import Link from "next/link";

export default function HomePage() {
  return (
    <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-10 px-5 py-12 sm:px-8 sm:py-16">
      <section className="relative overflow-hidden rounded-2xl border border-sent-border bg-sent-card px-6 py-10 sm:px-10 sm:py-14">
        <div
          aria-hidden="true"
          className="sent-dots pointer-events-none absolute inset-0 [mask-image:radial-gradient(ellipse_75%_80%_at_80%_20%,black_20%,transparent_100%)] opacity-60"
        />
        <div className="relative grid items-center gap-10 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,0.85fr)]">
          <div className="space-y-5">
            <h1 className="font-display text-4xl text-balance text-sent-fg sm:text-5xl">
              A personal assistant you text.
            </h1>
            <p className="max-w-lg text-[15px] leading-relaxed text-pretty text-sent-muted-fg">
              Get a dedicated phone number for your calendar, reminders,
              research, PDFs, and email. Anything sent to someone else waits for
              your approval.
            </p>
            <div className="flex flex-wrap items-center gap-3 pt-1">
              <Link
                href="/signup"
                className="rounded-lg bg-sent-accent px-4 py-2.5 text-sm font-medium text-sent-accent-fg transition-opacity hover:opacity-90"
              >
                Get started
              </Link>
              <Link
                href="/signin"
                className="rounded-lg border border-sent-line-strong bg-sent-bg px-4 py-2.5 text-sm font-medium text-sent-fg transition-colors hover:border-sent-fg"
              >
                Sign in
              </Link>
            </div>
          </div>

          <div className="overflow-hidden rounded-xl border border-sent-border bg-sent-bg shadow-xs">
            <div className="flex items-center justify-between border-b border-sent-border bg-sent-card px-4 py-2.5">
              <div className="flex items-center gap-2">
                <span className="size-2 rounded-full bg-emerald-500" />
                <span className="text-xs font-medium text-sent-fg">
                  Messages
                </span>
              </div>
              <span className="font-mono text-[11px] text-sent-muted-fg">
                SMS
              </span>
            </div>
            <div className="flex flex-col gap-3 p-4 text-[13px]">
              <div className="flex flex-col items-start gap-1">
                <div className="max-w-[88%] rounded-2xl rounded-bl-md border border-sky-200/80 bg-sky-50/80 px-3.5 py-2 text-sent-fg dark:border-sky-400/20 dark:bg-sky-400/10">
                  Move Friday dinner to 8pm and invite Alex.
                </div>
                <span className="text-[11px] text-sent-muted-fg">You</span>
              </div>

              <div className="rounded-xl border border-amber-500/45 bg-amber-500/5 p-3">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-medium text-sent-fg">
                    Approval needed
                  </span>
                  <span className="text-[11px] text-sent-muted-fg">
                    Calendar invite
                  </span>
                </div>
                <p className="mt-1 text-xs text-sent-muted-fg">
                  Invite alex@example.com to Friday Dinner, 8:00 PM to 10:00 PM.
                </p>
                <div className="mt-2.5 flex items-center justify-end gap-2">
                  <span className="rounded border border-sent-line-strong bg-sent-card px-2.5 py-1 text-xs font-medium text-sent-muted-fg">
                    Deny
                  </span>
                  <span className="rounded bg-sent-fg px-2.5 py-1 text-xs font-medium text-sent-bg">
                    Approve
                  </span>
                </div>
              </div>

              <div className="flex flex-col items-end gap-1">
                <div className="max-w-[88%] rounded-2xl rounded-br-md bg-sky-100/80 px-3.5 py-2 text-sent-fg dark:bg-sky-400/20">
                  Done. Moved Friday Dinner to 8:00 PM and invited Alex.
                </div>
                <span className="text-[11px] text-sent-muted-fg">
                  Assistant
                </span>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section className="grid gap-4 sm:grid-cols-3">
        {[
          {
            title: "Your own number",
            body: "Text your assistant to manage your schedule, remember details, look things up, or generate a PDF.",
          },
          {
            title: "Calendar and email",
            body: "Connect Google Calendar and send-only Gmail. Disconnect anytime to remove access right away.",
          },
          {
            title: "You approve first",
            body: "Invites and emails wait for your approval before anything goes out to another person.",
          },
        ].map((card) => (
          <div
            key={card.title}
            className="rounded-xl border border-sent-border bg-sent-card p-5 transition-colors hover:border-sent-line-strong"
          >
            <h2 className="text-base font-medium text-sent-fg">{card.title}</h2>
            <p className="mt-1.5 text-sm leading-relaxed text-pretty text-sent-muted-fg">
              {card.body}
            </p>
          </div>
        ))}
      </section>
    </main>
  );
}
