import type { ReactNode } from "react";

/** A signed-in page: a heading, one line about it, and what it holds. */
export function Page({
  title,
  intro,
  wide,
  children,
}: {
  title: string;
  intro: string;
  wide?: boolean;
  children: ReactNode;
}) {
  return (
    <main
      id="main"
      className={`mx-auto flex w-full flex-1 flex-col gap-8 px-5 py-12 sm:px-8 sm:py-16 ${wide ? "max-w-5xl" : "max-w-2xl"}`}
    >
      <div className="space-y-2">
        <h1 className="font-display text-4xl text-sent-fg">{title}</h1>
        <p className="text-base text-pretty text-sent-muted-fg">{intro}</p>
      </div>
      {children}
    </main>
  );
}
