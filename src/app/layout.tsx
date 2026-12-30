import type { Metadata, Viewport } from "next";
import { Geist_Mono, Inter, Newsreader } from "next/font/google";
import { SITE } from "@/components/site";
import { SiteHeader } from "@/components/site-header";
import { appOrigin } from "@/lib/env";
import "./globals.css";

const inter = Inter({
  subsets: ["latin"],
  variable: "--font-inter",
  display: "swap",
});

const geistMono = Geist_Mono({
  subsets: ["latin"],
  variable: "--font-geist-mono",
  display: "swap",
});

const newsreader = Newsreader({
  subsets: ["latin"],
  variable: "--font-newsreader",
  weight: ["400", "500"],
  display: "swap",
});

const origin = appOrigin();

export const metadata: Metadata = {
  ...(origin && { metadataBase: new URL(origin) }),
  title: {
    default: `${SITE.name}: ${SITE.tagline}`,
    template: `%s | ${SITE.name}`,
  },
  description: SITE.description,
  applicationName: SITE.name,
  openGraph: {
    type: "website",
    siteName: SITE.name,
    title: SITE.tagline,
    description: SITE.description,
  },
  twitter: { card: "summary_large_image" },
};

export const viewport: Viewport = {
  colorScheme: "light dark",
  viewportFit: "cover",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#fdfcfc" },
    { media: "(prefers-color-scheme: dark)", color: "#0d0b0a" },
  ],
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="en"
      className={`${inter.variable} ${geistMono.variable} ${newsreader.variable} h-full antialiased`}
    >
      <body className="flex min-h-full flex-col bg-sent-bg font-sans text-sent-fg">
        <a
          href="#main"
          className="btn btn-primary fixed top-3 left-3 z-30 -translate-y-20 focus:translate-y-0"
        >
          Skip to Content
        </a>
        <SiteHeader />
        <div className="flex flex-1 flex-col">{children}</div>
        <footer className="border-t border-sent-line pt-6 pb-[calc(1.5rem+env(safe-area-inset-bottom))]">
          <div className="mx-auto flex w-full max-w-5xl flex-wrap items-center justify-between gap-x-6 gap-y-3 px-5 text-sm text-sent-muted-fg sm:px-8">
            <span>
              Built on{" "}
              <a
                href="https://docs.sent.dm"
                className="link"
                translate="no"
                target="_blank"
                rel="noopener noreferrer"
              >
                Sent&nbsp;Agents
              </a>
            </span>
            {SITE.repository && (
              <a
                href={SITE.repository}
                className="link"
                target="_blank"
                rel="noopener noreferrer"
              >
                View the Source
              </a>
            )}
          </div>
        </footer>
      </body>
    </html>
  );
}
