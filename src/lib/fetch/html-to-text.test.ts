import { describe, expect, it } from "vitest";
import { decodeEntities, htmlToText } from "./html-to-text";

describe("htmlToText", () => {
  const page = `<!doctype html>
<html lang="sv">
<head>
  <title>Bageriet &amp; Co | Uppsala</title>
  <meta name="description" content="Surdegsbröd och kardemummabullar sedan 1998.">
  <style>body { color: red }</style>
  <script>window.track("visit")</script>
</head>
<body>
  <header><nav><a href="/">Hem</a> <a href="/meny">Meny</a></nav></header>
  <main>
    <h1>V&auml;lkommen till Bageriet</h1>
    <p>Vi bakar <strong>allt</strong> på plats.<br>Öppet varje dag.</p>
    <!-- TODO: add summer hours -->
    <ul><li>Kardemummabulle – 35&nbsp;kr</li><li>Surdegslimpa</li></ul>
    <noscript>Enable JavaScript</noscript>
    <svg><text>logo</text></svg>
  </main>
  <footer>&copy; 2026 Bageriet</footer>
</body>
</html>`;

  it("extracts title, description and readable body text", () => {
    expect(htmlToText(page)).toEqual({
      title: "Bageriet & Co | Uppsala",
      description: "Surdegsbröd och kardemummabullar sedan 1998.",
      text: [
        "Hem Meny",
        "Välkommen till Bageriet",
        "Vi bakar allt på plats.",
        "Öppet varje dag.",
        "- Kardemummabulle – 35 kr",
        "- Surdegslimpa",
        "© 2026 Bageriet",
      ].join("\n"),
    });
  });

  it("drops scripts, styles, comments and other non-text content", () => {
    const { text } = htmlToText(page);
    for (const hidden of [
      "track",
      "color: red",
      "TODO",
      "Enable JavaScript",
      "logo",
    ]) {
      expect(text).not.toContain(hidden);
    }
  });

  it("keeps <header> content while dropping <head>", () => {
    expect(
      htmlToText("<head><title>x</title></head><header>Top</header>").text,
    ).toBe("Top");
  });

  it("drops an unclosed script to the end of the document", () => {
    expect(htmlToText("<p>Before</p><script>evil(); <p>after</p>").text).toBe(
      "Before",
    );
  });

  it("treats escaped markup as text, never as tags", () => {
    expect(
      htmlToText("<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>").text,
    ).toBe("<script>alert(1)</script>");
  });

  it("keeps a lone < in text", () => {
    expect(htmlToText("<p>2 < 3 and 5 > 4</p>").text).toBe("2 < 3 and 5 > 4");
  });

  it("falls back to og:description", () => {
    expect(
      htmlToText('<meta property="og:description" content="From OG">')
        .description,
    ).toBe("From OG");
    expect(
      htmlToText(
        '<meta property="og:description" content="OG"><meta name="description" content="Main">',
      ).description,
    ).toBe("Main");
  });

  it("returns nulls when there is no title or description", () => {
    expect(htmlToText("<p>Just text</p>")).toEqual({
      title: null,
      description: null,
      text: "Just text",
    });
  });

  it("handles plain text input", () => {
    expect(htmlToText("Line one\n\n\n\nLine two").text).toBe(
      "Line one\nLine two",
    );
  });

  describe("regressions from review", () => {
    it("keeps the page when </head> is left out", () => {
      expect(
        htmlToText(
          "<html><head><title>T</title><body><header>Logo</header><p>Hello world</p>",
        ),
      ).toMatchObject({ title: "T", text: "Logo\nHello world" });
      expect(
        htmlToText("<html><head><title>T</title><body><p>Hello world</p>").text,
      ).toBe("Hello world");
    });

    it("keeps the page when there is no </head> and no <body>", () => {
      expect(
        htmlToText("<head><style>p{}</style><p>Hello</p><header>Top</header>")
          .text,
      ).toBe("Hello\nTop");
    });

    it("does not end <head> at </header>", () => {
      expect(
        htmlToText(
          "<head><title>T</title></head><header>Logo</header><p>Hi</p>",
        ).text,
      ).toBe("Logo\nHi");
    });

    it("treats <!-- inside a script as script content", () => {
      expect(
        htmlToText("<script>var a='<!--';</script><p>Visible text</p>").text,
      ).toBe("Visible text");
    });

    it("treats <script> inside a comment as comment content", () => {
      expect(htmlToText("<!-- <script> --><p>Visible text</p>").text).toBe(
        "Visible text",
      );
    });

    it("keeps a > inside a quoted attribute inside the tag", () => {
      expect(htmlToText('<p><a title="x > y">Link</a></p>').text).toBe("Link");
      expect(htmlToText(`<p><img alt='a > b'>Caption</p>`).text).toBe(
        "Caption",
      );
      expect(
        htmlToText('<meta name="description" content="Fika > coffee">')
          .description,
      ).toBe("Fika > coffee");
    });

    it("still strips a tag with an unmatched quote", () => {
      expect(htmlToText(`<p><a href=x'y>Link</a></p>`).text).toBe("Link");
    });
  });

  // Pages are untrusted and up to 2 MB: hostile markup must not make the
  // converter quadratic. The bound is generous to stay stable on slow CI.
  it.each([
    ["unclosed scripts", "<script".repeat(250_000)],
    ["unclosed comments", "<!--".repeat(500_000)],
    ["lone angle brackets", "<".repeat(2_000_000)],
    ["unterminated tags", "<a ".repeat(650_000)],
    ["entity-like text", "&#1".repeat(650_000)],
    ["meta tags", '<meta content="x"'.repeat(110_000)],
    ["quoted attributes without >", '<a "x"'.repeat(330_000)],
    ["unmatched quotes", '<a title="'.repeat(200_000)],
    ["unclosed heads", "<head".repeat(400_000)],
    ["heads with headers", "<head></header>".repeat(130_000)],
  ])("stays fast on 2 MB of %s", (_label, input) => {
    const started = performance.now();
    htmlToText(input);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe("decodeEntities", () => {
  it.each([
    ["&aring;&auml;&ouml; &Aring;&Auml;&Ouml;", "åäö ÅÄÖ"],
    ["&#229;&#xE4;&#XF6;", "åäö"],
    ["&euro;12 &ndash; &hellip;", "€12 – …"],
    ["&unknown; stays", "&unknown; stays"],
    // Regression: names on Object.prototype must not decode to functions
    ["a &toString; b", "a &toString; b"],
    ["&valueOf;&constructor;", "&valueOf;&constructor;"],
    ["&amp;lt;", "&lt;"],
    ["&#0; &#xD800; &#x110000;", "� � �"],
    ["no entities", "no entities"],
  ])("decodes %j", (input, expected) => {
    expect(decodeEntities(input)).toBe(expected);
  });
});
