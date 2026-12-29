// What the built page needs before it can start (#56).
//
// For about a minute after a deploy, some of Cloudflare's servers have the new
// version and some still have the old one, and each request can reach either.
// A file whose name comes from its contents exists in one version only. When
// the script was such a file, a server on the other version answered for it
// with index.html, and the page never started. So the script has the same
// address in every version, and nothing else may be needed.
//
// This runs the real production build, in memory, and lists what comes out.
import { beforeAll, describe, expect, it, vi } from "vitest";
import { build } from "vite";

let files;
beforeAll(async () => {
  // Vitest sets NODE_ENV to "test", which would build React's development copy.
  vi.stubEnv("NODE_ENV", "production");
  ({ output: files } = await build({ logLevel: "silent", build: { write: false } }));
  vi.unstubAllEnvs();
});

const named = (name) => files.find((file) => file.fileName === name);

describe("the built site", () => {
  // The fonts keep their hashes. The page starts without them, in a fallback
  // face. If this fails on a new file, see "Deployment" in CLAUDE.md: a plain
  // `import "./x.css"` builds a stylesheet, and an `import()` a second script,
  // and both would have a hash in their names.
  it("is a page and one script, under names that never change, and the fonts", () => {
    const rest = files.map((file) => file.fileName).filter((name) => !name.endsWith(".woff2"));
    expect(rest.sort()).toEqual(["assets/index.js", "index.html"]);
  });

  it("has a page that asks for that script and no stylesheet", () => {
    const page = named("index.html").source;
    expect(page.match(/<script[^>]*\ssrc="[^"]*"/g)).toEqual([
      '<script type="module" crossorigin src="/assets/index.js"',
    ]);
    expect(page).not.toMatch(/rel="(stylesheet|modulepreload)"/);
  });

  it("has the styles inside the script, so the two can't come from different versions", () => {
    const script = named("assets/index.js").code;
    expect(script).toContain("--row-tint:");
    expect(script).toContain("@font-face");
  });
});
