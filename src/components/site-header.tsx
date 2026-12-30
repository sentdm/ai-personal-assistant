"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { SentMark } from "./sent-mark";
import { SITE } from "./site";

/** `personal` pages show what belongs to whoever is signed in, and say so to anyone else. */
const NAV_ITEMS = [
  { href: "/demo/plan-dinner", section: "/demo", label: "Demo" },
  {
    href: "/approvals",
    section: "/approvals",
    label: "Approvals",
    personal: true,
  },
  {
    href: "/integrations",
    section: "/integrations",
    label: "Connected Apps",
    personal: true,
  },
  { href: "/account", section: "/account", label: "Account", personal: true },
] as const;

export function SiteHeader() {
  const pathname = usePathname();
  const onPersonal = NAV_ITEMS.some(
    (item) => "personal" in item && pathname === item.section,
  );
  const links = NAV_ITEMS.map(({ href, section, label }) => {
    const active = pathname === section || pathname.startsWith(`${section}/`);
    return (
      <Link
        key={href}
        href={href}
        aria-current={active ? "page" : undefined}
        className={`shrink-0 rounded-md px-3 py-2 text-sm font-medium transition-colors ${
          active
            ? "bg-sent-muted text-sent-fg"
            : "text-sent-muted-fg hover:text-sent-fg"
        }`}
      >
        {label}
      </Link>
    );
  });

  return (
    <header className="sticky top-0 z-20 border-b border-sent-line bg-sent-bg/90 pt-[env(safe-area-inset-top)] backdrop-blur-md">
      <div className="mx-auto flex h-16 w-full max-w-5xl items-center gap-4 px-5 sm:px-8">
        <Link
          href="/"
          translate="no"
          className="flex min-w-0 items-center gap-2.5 rounded-md text-sent-fg"
        >
          <SentMark className="size-5 shrink-0" />
          <span className="truncate text-[15px] font-semibold tracking-tight">
            {SITE.name}
          </span>
        </Link>
        <nav aria-label="Main" className="hidden items-center gap-0.5 md:flex">
          {links}
        </nav>
        <div
          className={`ml-auto shrink-0 items-center gap-1 ${onPersonal ? "hidden" : "flex"}`}
        >
          <Link
            href="/signin"
            className="rounded-md px-3 py-2 text-sm font-medium text-sent-muted-fg transition-colors hover:text-sent-fg"
          >
            Sign In
          </Link>
          <Link
            href="/signup"
            className="btn btn-primary hidden sm:inline-flex"
          >
            Get Your Number
          </Link>
        </div>
      </div>
      <nav
        aria-label="Main"
        className="flex items-center gap-0.5 overflow-x-auto border-t border-sent-line px-3 py-1 md:hidden"
      >
        {links}
      </nav>
    </header>
  );
}
