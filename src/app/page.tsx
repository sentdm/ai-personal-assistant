import Link from "next/link";
import { Message, Phone } from "@/components/phone";
import { SITE } from "@/components/site";
import { SCENES } from "./demo/scenes";
import { HomeDetails } from "./home-details";

export default function HomePage() {
  const dinner = SCENES[0]!.opening.filter((entry) => entry.kind === "message");

  return (
    <main id="main" className="flex w-full flex-1 flex-col">
      <section className="relative overflow-hidden border-b border-sent-line">
        <div
          aria-hidden="true"
          className="sent-dots pointer-events-none absolute inset-0 [mask-image:radial-gradient(ellipse_55%_90%_at_82%_40%,black_15%,transparent_100%)] opacity-70"
        />
        <div className="relative mx-auto grid w-full max-w-5xl items-center gap-12 px-5 py-14 sm:px-8 sm:py-20 lg:grid-cols-[minmax(0,1fr)_23rem] lg:gap-16">
          <div>
            <h1 className="font-display text-5xl text-sent-fg sm:text-6xl">
              {SITE.tagline}
            </h1>
            <p className="mt-6 max-w-lg text-lg leading-relaxed text-pretty text-sent-muted-fg">
              {SITE.description}
            </p>
            <div className="mt-8 flex flex-wrap items-center gap-3">
              <Link href="/demo/plan-dinner" className="btn btn-primary">
                Try the Demo
              </Link>
              <Link href="/signup" className="btn">
                Get Your Number
              </Link>
            </div>
          </div>
          <Phone
            contact="Assistant"
            detail="(212) 555-0100"
            className="mx-auto w-full max-w-[23rem]"
          >
            <div className="flex flex-col gap-2.5 px-4 pt-5 pb-7">
              {dinner.map((entry, i) => (
                <Message
                  key={entry.text}
                  mine={entry.from === "owner"}
                  speaker={entry.from === "owner" ? "You" : "Assistant"}
                  className="appear"
                  style={{ animationDelay: `${150 + i * 420}ms` }}
                >
                  {entry.text}
                </Message>
              ))}
            </div>
          </Phone>
        </div>
      </section>

      <section
        aria-labelledby="conversations"
        className="mx-auto w-full max-w-5xl px-5 py-14 sm:px-8 sm:py-20"
      >
        <h2
          id="conversations"
          className="font-display text-3xl text-sent-fg sm:text-4xl"
        >
          Pick a Conversation
        </h2>
        <p className="mt-3 max-w-xl text-base leading-relaxed text-pretty text-sent-muted-fg">
          Play the owner or a stranger, and watch what the app checks before the
          assistant can act.
        </p>
        <ul className="mt-8 grid border-t border-sent-border sm:grid-cols-2 sm:gap-x-12">
          {SCENES.map((scene) => (
            <li key={scene.slug} className="border-b border-sent-border">
              <Link
                href={`/demo/${scene.slug}`}
                className="group flex h-full flex-col gap-3 rounded-lg py-6"
              >
                <span
                  className={`max-w-full self-start rounded-[1.15rem] rounded-bl-md px-3.5 py-2 text-[15px] leading-snug transition-colors ${
                    scene.slug === "a-stranger-texts"
                      ? "bg-sent-muted text-sent-fg"
                      : "bg-sent-accent text-sent-accent-fg"
                  }`}
                >
                  {scene.opener}
                </span>
                <span className="text-sm leading-relaxed text-pretty text-sent-muted-fg">
                  <span className="font-semibold text-sent-fg underline decoration-sent-line-strong underline-offset-4 group-hover:decoration-current">
                    {scene.label}
                  </span>
                  <span className="mt-1.5 block">{scene.summary}</span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      </section>

      <HomeDetails />
    </main>
  );
}
