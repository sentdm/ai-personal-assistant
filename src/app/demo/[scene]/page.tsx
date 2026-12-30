import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Player } from "../player";
import { findScene, SCENES } from "../scenes";

export function generateStaticParams() {
  return SCENES.map(({ slug }) => ({ scene: slug }));
}

export async function generateMetadata({
  params,
}: PageProps<"/demo/[scene]">): Promise<Metadata> {
  const scene = findScene((await params).scene);
  return scene
    ? { title: `${scene.title} Demo`, description: scene.summary }
    : {};
}

export default async function DemoPage({ params }: PageProps<"/demo/[scene]">) {
  const { scene: slug } = await params;
  const scene = findScene(slug);
  if (!scene) notFound();

  return (
    <main
      id="main"
      className="mx-auto flex w-full max-w-5xl flex-1 flex-col px-5 py-10 sm:px-8 sm:py-14"
    >
      <nav
        aria-label="Demo Scenes"
        className="-mx-5 flex gap-1.5 overflow-x-auto px-5 pb-1 sm:mx-0 sm:flex-wrap sm:px-0"
      >
        {SCENES.map((other) => (
          <Link
            key={other.slug}
            href={`/demo/${other.slug}`}
            aria-current={other.slug === slug ? "page" : undefined}
            className="chip chip-tab shrink-0"
          >
            {other.label}
          </Link>
        ))}
      </nav>
      <div className="mt-8 mb-10 max-w-2xl space-y-3">
        <h1 className="font-display text-4xl text-balance text-sent-fg sm:text-5xl">
          {scene.title}
        </h1>
        <p className="text-lg leading-relaxed text-pretty text-sent-muted-fg">
          {scene.summary}
        </p>
      </div>
      <Player key={scene.slug} scene={scene} />
      <p className="mt-12 max-w-2xl text-sm leading-relaxed text-pretty text-sent-muted-fg">
        This is a simulation with made-up people. Nothing you type is stored or
        texted to anyone. The assistant’s lines are written in advance, but your
        reply is checked by the same code that checks a real one.
      </p>
    </main>
  );
}
