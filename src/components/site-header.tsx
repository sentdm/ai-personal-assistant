"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { SentMark } from "./sent-mark";

const NAV_ITEMS = [
  { href: "/approvals", label: "Approvals" },
  { href: "/integrations", label: "Connected apps" },
  { href: "/account", label: "Account" },
] as const;

export function SiteHeader() {
  const pathname = usePathname();

  return (
    <header className="sticky top-0 z-20 border-b border-sent-line bg-sent-bg/90 backdrop-blur-md">
      <div className="mx-auto flex h-15 w-full max-w-5xl items-center gap-6 px-5 sm:px-8">
        <Link
          href="/"
          className="flex items-center gap-2.5 text-sent-fg no-underline"
        >
          <SentMark className="size-5 shrink-0 text-sent-fg" />
          <span className="text-[15px] font-semibold tracking-tight">
            Personal Agent Platform
          </span>
        </Link>

        <nav aria-label="Primary" className="hidden items-center gap-1 sm:flex">
          {NAV_ITEMS.map((item) => {
            const active = pathname === item.href;
            return (
              <Link
                key={item.href}
                href={item.href}
                aria-current={active ? "page" : undefined}
                className={`relative rounded-md px-3 py-1.5 text-[13px] font-medium transition-colors ${
                  active
                    ? "text-sent-fg"
                    : "text-sent-muted-fg hover:text-sent-fg"
                }`}
              >
                {item.label}
                {active && (
                  <span
                    aria-hidden="true"
                    className="absolute inset-x-3 -bottom-[13px] h-0.5 bg-sent-accent"
                  />
                )}
              </Link>
            );
          })}
        </nav>

        <div className="ml-auto flex items-center gap-2">
          <Link
            href="/signin"
            className="rounded-md px-3 py-1.5 text-[13px] font-medium text-sent-muted-fg transition-colors hover:text-sent-fg"
          >
            Sign in
          </Link>
          <Link
            href="/signup"
            className="rounded-md bg-sent-accent px-3.5 py-1.5 text-[13px] font-medium text-sent-accent-fg transition-opacity hover:opacity-90"
          >
            Get started
          </Link>
        </div>
      </div>

      <nav
        aria-label="Mobile"
        className="flex items-center gap-1 overflow-x-auto border-t border-sent-line px-4 py-1.5 sm:hidden"
      >
        {NAV_ITEMS.map((item) => {
          const active = pathname === item.href;
          return (
            <Link
              key={item.href}
              href={item.href}
              aria-current={active ? "page" : undefined}
              className={`shrink-0 rounded-md px-2.5 py-1 text-xs font-medium ${
                active
                  ? "bg-sent-muted text-sent-fg"
                  : "text-sent-muted-fg hover:text-sent-fg"
              }`}
            >
              {item.label}
            </Link>
          );
        })}
      </nav>
    </header>
  );
}
