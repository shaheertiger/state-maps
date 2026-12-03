/**
 * IndexNow: tell Bing (and the other IndexNow engines) which URLs are new or changed.
 *
 * Runs after the build, on production builds only (VERCEL_ENV=production), so preview
 * deploys never ping. Reads the built sitemaps in out/, compares each URL's lastmod with
 * data/indexnow-last.json, and posts only new or changed URLs. With no snapshot file it
 * posts every URL in the sitemaps.
 *
 * The snapshot is a committed file, so a Vercel build can't save it: refresh it in the
 * repo after a production deploy with `npm run indexnow:snapshot` (writes the file from
 * the local build without posting). Until then a later build re-posts the same changed
 * URLs, which IndexNow accepts.
 *
 *   tsx scripts/indexnow-submit.ts            post (production only)
 *   tsx scripts/indexnow-submit.ts --dry-run  print what would be posted
 *   tsx scripts/indexnow-submit.ts --snapshot write data/indexnow-last.json, post nothing
 *   tsx scripts/indexnow-submit.ts --urls-file f   post the paths/URLs listed in f (one-off, e.g. removed URLs)
 *
 * Removed URLs (Dec 3, 2026): Bing Webmaster asked to "Notify IndexNow of dead links". A URL that
 * dropped out of the sitemap since the snapshot, and every new redirect source in vercel.json, now
 * 308s or 404s and is never in the sitemap again, so it is posted too, or Bing keeps recrawling it.
 * The one-time list of every older removed URL is docs/indexnow-removed-2026-12-03.txt.
 *
 * Never fails the build: an IndexNow error is logged and the script exits 0.
 */
import fs from "node:fs";
import path from "node:path";
import { SITE } from "../lib/site";

const ENDPOINT = "https://api.indexnow.org/indexnow";
const root = process.cwd();
const out = path.join(root, "out");
const snapshotFile = path.join(root, "data/indexnow-last.json");
const args = new Set(process.argv.slice(2));
const dryRun = args.has("--dry-run");
const snapshotOnly = args.has("--snapshot");

type Snapshot = { submitted: string; urls: Record<string, string>; redirects?: string[] };

function key(): string {
  const files = fs.readdirSync(path.join(root, "public")).filter((f) => /^[a-f0-9]{32}\.txt$/.test(f));
  if (files.length !== 1) throw new Error(`expected one IndexNow key file in public/, found ${files.length}`);
  const k = fs.readFileSync(path.join(root, "public", files[0]), "utf8").trim();
  if (`${k}.txt` !== files[0]) throw new Error(`public/${files[0]} must contain its own key`);
  return k;
}

function sitemapUrls(): Record<string, string> {
  const read = (f: string) => fs.readFileSync(path.join(out, f), "utf8");
  const urls: Record<string, string> = {};
  const index = read("sitemap.xml");
  for (const [, loc] of index.matchAll(/<sitemap>\s*<loc>([^<]+)<\/loc>/g)) {
    const xml = read(loc.slice(SITE.url.length + 1));
    for (const [, u, lm] of xml.matchAll(/<url><loc>([^<]+)<\/loc><lastmod>([^<]+)<\/lastmod><\/url>/g)) urls[u] = lm;
  }
  if (Object.keys(urls).length === 0) throw new Error("no URLs found in out/sitemap*.xml");
  return urls;
}

/** Concrete redirect sources in vercel.json (patterns with : * ( are skipped), as absolute URLs. */
function redirectSources(): string[] {
  const cfg = JSON.parse(fs.readFileSync(path.join(root, "vercel.json"), "utf8"));
  return ((cfg.redirects ?? []) as { source: string }[])
    .map((r) => r.source)
    .filter((s) => s.startsWith("/") && !/[:*(]/.test(s))
    .map((s) => SITE.url + s);
}

async function post(urls: string[]) {
  const k = key();
  const host = new URL(SITE.url).host;
  for (let i = 0; i < urls.length; i += 10000) {
    const urlList = urls.slice(i, i + 10000);
    const res = await fetch(ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ host, key: k, keyLocation: `${SITE.url}/${k}.txt`, urlList }),
    });
    // 200 OK, 202 Accepted (key check pending) are success; 403 bad key, 422 URL/host mismatch, 429 too many.
    console.log(`indexnow: POST ${urlList.length} URLs -> ${res.status} ${res.statusText}`);
    if (res.status !== 200 && res.status !== 202) console.warn(`indexnow: ${(await res.text()).slice(0, 300)}`);
  }
}

async function main() {
  const production = process.env.VERCEL_ENV === "production";
  if (!production && !dryRun && !snapshotOnly) {
    console.log("indexnow: skipped (not a production build)");
    return;
  }
  if (SITE.url.includes("example.com")) {
    console.log("indexnow: skipped (SITE.url is the placeholder)");
    return;
  }
  const fileIdx = process.argv.indexOf("--urls-file");
  if (fileIdx > -1) {
    // One-off list of paths or URLs, one per line.
    const list = [...new Set(fs.readFileSync(process.argv[fileIdx + 1], "utf8").split("\n")
      .map((l) => l.trim().replace(/^https?:\/\/(www\.)?statemaps\.net/, ""))
      .filter((p) => p.startsWith("/"))
      .map((p) => SITE.url + p))];
    console.log(`indexnow: ${list.length} URLs from ${process.argv[fileIdx + 1]}`);
    if (dryRun) list.forEach((u) => console.log(`  ${u}`));
    else await post(list);
    return;
  }
  const current = sitemapUrls();
  const redirects = redirectSources();
  const today = new Date().toISOString().slice(0, 10);
  const snapshot = (): Snapshot => ({ submitted: today, urls: current, redirects });
  if (snapshotOnly) {
    fs.writeFileSync(snapshotFile, JSON.stringify(snapshot(), null, 2) + "\n");
    console.log(`indexnow: wrote snapshot of ${Object.keys(current).length} URLs to data/indexnow-last.json`);
    return;
  }
  const last: Snapshot | null = fs.existsSync(snapshotFile) ? JSON.parse(fs.readFileSync(snapshotFile, "utf8")) : null;
  const changed = Object.entries(current)
    .filter(([u, lm]) => !last || last.urls[u] !== lm)
    .map(([u]) => u);
  // Removed since the snapshot: pages that left the sitemap, and redirect sources added to vercel.json.
  // A snapshot without `redirects` predates this check, so only sources not in the old sitemap count.
  const removed = new Set<string>();
  if (last) {
    for (const u of Object.keys(last.urls)) if (!(u in current)) removed.add(u);
    const before = new Set(last.redirects ?? []);
    for (const u of redirects) if (!before.has(u) && (last.redirects || u in last.urls)) removed.add(u);
  }
  const gone = [...removed].filter((u) => !(u in current));
  console.log(`indexnow: ${changed.length} of ${Object.keys(current).length} URLs ${last ? `new or changed since ${last.submitted}` : "(first submission: all)"} + ${gone.length} removed`);
  const urls = [...changed, ...gone];
  if (urls.length === 0) return;
  if (dryRun) {
    for (const u of urls) console.log(`  ${u}`);
    return;
  }
  await post(urls);
  // Saved for local runs; on Vercel this file isn't kept (see the note at the top).
  fs.writeFileSync(snapshotFile, JSON.stringify(snapshot(), null, 2) + "\n");
}

main().catch((e) => {
  console.warn(`indexnow: failed, build continues: ${e instanceof Error ? e.message : e}`);
});
