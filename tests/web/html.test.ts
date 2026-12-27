import { expect, it } from "vitest";
import { htmlToText, readHtml } from "@/lib/web/html";

it("keeps what a reader would see", () => {
  expect(
    htmlToText(`<!doctype html><html><head><title>Menu</title>
      <style>p { color: red }</style><SCRIPT>if (a < b) alert("x</p>")</SCRIPT></head>
      <body><!-- hidden <p>note</p> --><h1>Caf&eacute; &amp; Bar</h1>
      <p>Open   9&ndash;5,<br>5 < 6 &#x2713;</p><ul><li>One<li>Two</ul></body></html>`),
  ).toBe("Menu\n\nCaf&eacute; & Bar\n\nOpen 9–5,\n5 < 6 ✓\n\nOne\nTwo");
});

it("doesn't decode twice", () => {
  expect(htmlToText("&amp;lt;b&amp;gt; &#38;lt;")).toBe("&lt;b&gt; &lt;");
});

it("stays fast on hostile pages", () => {
  const started = performance.now();
  for (const piece of ["<script>", "<!--", "<", "</", "<script", "&#x", "< "])
    htmlToText(piece.repeat((1024 * 1024) / piece.length));
  expect(performance.now() - started).toBeLessThan(2_000);
});

it("finds where links go, and ignores hidden ones", () => {
  expect(
    readHtml(`<a class="x" href="/a?x=1&amp;y=2">A</a> <A HREF='b'>B</A><a href=c>C</a>
      <!-- <a href="d">D</a> --><script>"<a href='e'>"</script><a name="f">F</a>`)
      .hrefs,
  ).toEqual(["/a?x=1&y=2", "b", "c"]);
});
