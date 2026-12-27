import type { Metadata, Viewport } from "next";
import { Geist_Mono, Inter, Newsreader } from "next/font/google";
import { SiteHeader } from "@/components/site-header";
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

export const metadata: Metadata = {
  title: "Personal Agent Platform",
  description: "A personal assistant you reach by text.",
};

export const viewport: Viewport = {
  colorScheme: "light dark",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="en"
      className={`${inter.variable} ${geistMono.variable} ${newsreader.variable} h-full antialiased`}
    >
      <body className="flex min-h-full flex-col bg-sent-bg font-sans text-sent-fg">
        <SiteHeader />
        <div className="flex flex-1 flex-col">{children}</div>
        <footer className="border-t border-sent-line py-6">
          <div className="mx-auto flex w-full max-w-5xl flex-wrap items-center justify-between gap-2 px-5 text-xs text-sent-muted-fg sm:px-8">
            <span className="font-medium text-sent-fg">
              Personal Agent Platform
            </span>
            <span>Built on Sent Agents</span>
          </div>
        </footer>
      </body>
    </html>
  );
}
