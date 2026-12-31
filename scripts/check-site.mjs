import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { runInNewContext } from "node:vm";
import { analyticsTags } from "../src/site-settings.js";
import { findShortestChain } from "../src/chain-engine.js";
import { buildParentPairs } from "../src/pair-engine.js";
import { loadBreedingEvidence } from "./breeding-1-0-evidence.mjs";

const root = resolve(process.argv[2] || "dist");
const errors = [];
const htmlFiles = [];
const pages = new Map();
const origin = "https://palworldbreedingcombos.com";

// The generator emits static HTML. Keep schema, shared chrome, breadcrumbs,
// calculator tabs and roster options out of editorial content assertions.
const text = (html = "") => html.replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/\s+/g, " ").trim();
function editorialMain(html) {
  const clean = html.replace(/<!--[\s\S]*?-->/g, "").replace(/<(script|style|template)\b[^>]*>[\s\S]*?<\/\1>/gi, "");
  const main = clean.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)?.[1] || "";
  return main.replace(/<(header|footer|nav|form|datalist)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<(p|div)\b[^>]*class="[^"]*\b(?:breadcrumb|mode-tabs)\b[^"]*"[^>]*>[\s\S]*?<\/\1>/gi, "");
}
function bodyLinks(main) {
  return [...main.matchAll(/<a\b[^>]*\shref="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)]
    .filter((match) => text(match[2]))
    .map((match) => match[1].replace(/&amp;/g, "&"));
}
function describePage(html) {
  const head = html.match(/<head>([\s\S]*?)<\/head>/i)?.[1].replace(/<!--[\s\S]*?-->/g, "").replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "") || "";
  const main = editorialMain(html);
  const single = (source, pattern) => {
    const matches = [...source.matchAll(pattern)];
    return matches.length === 1 ? text(matches[0][1]) : "";
  };
  return {
    html, main, links: bodyLinks(main),
    title: single(head, /<title>([\s\S]*?)<\/title>/gi),
    description: single(head, /<meta\b[^>]*name="description"[^>]*content="([^"]*)"[^>]*>/gi),
    canonical: single(head, /<link\b[^>]*rel="canonical"[^>]*href="([^"]*)"[^>]*>/gi),
    robots: single(head, /<meta\b[^>]*name="robots"[^>]*content="([^"]*)"[^>]*>/gi),
    ogUrl: single(head, /<meta\b[^>]*property="og:url"[^>]*content="([^"]*)"[^>]*>/gi),
    h1: single(main, /<h1\b[^>]*>([\s\S]*?)<\/h1>/gi),
    lead: text(main.match(/<p\b[^>]*class="lede"[^>]*>([\s\S]*?)<\/p>/i)?.[1]),
    faq: text([...main.matchAll(/<details\b[^>]*>([\s\S]*?)<\/details>/gi)].map((match) => match[1]).join(" "))
  };
}

async function walk(dir) {
  for (const entry of await readdir(dir)) {
    const path = join(dir, entry);
    const info = await stat(path);
    if (info.isDirectory()) await walk(path);
    else if (entry.endsWith(".html")) htmlFiles.push(path);
  }
}

await walk(root);
for (const file of htmlFiles) {
  const html = await readFile(file, "utf8");
  const route = `/${relative(root, file).split(sep).join("/").replace(/index\.html$/, "")}`;
  pages.set(route, describePage(html));
  const analyticsEntries = html.match(/<script type="module" src="\/assets\/analytics\.js\?v=[a-f0-9]{12}"><\/script>/g) || [];
  if (analyticsEntries.length !== 1) errors.push(`${route}: expected one shared analytics entrypoint`);
  for (const [, attributes, body] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (attributes.includes('type="application/ld+json"')) continue;
    if (body.trim() || /\bsrc="(?:https?:)?\/\//i.test(attributes)) errors.push(`${route}: unexpected inline or external executable script`);
  }
  for (const required of ["<title>", "name=\"description\"", "name=\"robots\"", "property=\"og:title\"", "property=\"og:description\"", "property=\"og:image\"", "name=\"twitter:image\""]) {
    if (!html.includes(required)) errors.push(`${file}: missing ${required}`);
  }
  if (!html.includes('name="p:domain_verify" content="876c1aee0d58498f8f084d242da8b83d"')) errors.push(`${file}: missing Pinterest domain verification`);
  const is404 = file.endsWith("404.html");
  if (!is404 && (!html.includes('rel="canonical"') || !html.includes('property="og:url"'))) errors.push(`${file}: missing canonical URL metadata`);
  if (is404 && (!html.includes('name="robots" content="noindex,nofollow"') || html.includes('rel="canonical"') || html.includes('type="application/ld+json"'))) errors.push(`${file}: 404 must be noindex without canonical or schema`);
  for (const match of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
    try {
      const schema = JSON.parse(match[1]);
      if (schema["@context"] !== "https://schema.org") errors.push(`${file}: JSON-LD missing schema.org context`);
    } catch (error) {
      errors.push(`${file}: invalid JSON-LD (${error.message})`);
    }
  }
  if (!is404 && !html.includes('<script type="application/ld+json">')) errors.push(`${file}: missing JSON-LD`);
  for (const match of html.matchAll(/href="([^"]+)"/g)) {
    const href = match[1];
    if (href === "#" || href.startsWith("javascript:")) errors.push(`${file}: invalid internal link ${href}`);
    if (!href.startsWith("/") || href.startsWith("//")) continue;
    const clean = href.split(/[?#]/)[0];
    if (/\.[a-z]+$/i.test(clean)) continue;
    const target = clean === "/" ? join(root, "index.html") : join(root, clean.slice(1), "index.html");
    try { await stat(target); } catch { errors.push(`${file}: broken route ${href}`); }
  }
}

const sitemap = await readFile(join(root, "sitemap.xml"), "utf8");
const redirects = await readFile(join(root, "_redirects"), "utf8");
for (const file of htmlFiles) {
  const html = await readFile(file, "utf8");
  if (!html.includes('name="robots" content="noindex,nofollow"')) continue;
  const canonical = html.match(/rel="canonical" href="([^"]+)"/)?.[1];
  if (canonical && sitemap.includes(`<loc>${canonical}</loc>`)) errors.push(`${file}: noindex canonical appears in sitemap`);
}

for (const required of ["robots.txt", "sitemap.xml", "_redirects", "404.html", "favicon.svg", "site.webmanifest", "brand/logo-mark.png", "brand/logo-mark-512.png", "brand/apple-touch-icon.png", "brand/og-default.png", "assets/dataset.json", "assets/app.js", "assets/analytics.js", "assets/chain-engine.js", "assets/pair-engine.js", "assets/styles.css"]) {
  try { await stat(join(root, required)); } catch { errors.push(`missing build artifact ${required}`); }
}
if (!redirects.includes("Cloudflare Bulk Redirects") || !redirects.includes("does not support domain-level matching")) errors.push("Cloudflare host redirect handoff missing");

const anubisPath = "/breeding/anubis/";
const checksPath = "/breeding/1-0-checks/";
const interactiveRoutes = ["/", "/combos/", "/chain/"];
const staticRoutes = ["/palcalc/", "/how-to-use/", "/guide/", "/guide/breeding-basics/", "/data-sources/", "/about/", "/contact/", "/privacy/", "/terms/", "/disclaimer/", "/guide/breeding-formula/"];
if (pages.get("/")?.html.includes('data-build="production"')) staticRoutes.push(anubisPath, checksPath);
else {
  for (const route of [anubisPath, checksPath]) {
    if (pages.has(route)) errors.push(`${route}: unapproved preview data must not generate this guide`);
  }
}
for (const route of [...interactiveRoutes, ...staticRoutes]) {
  const page = pages.get(route);
  if (!page) { errors.push(`missing generated route ${route}`); continue; }
  const { html } = page;
  if (interactiveRoutes.includes(route)) {
    if (!html.includes("data-dataset-url") || !html.includes("/assets/app.js")) errors.push(`${route}: interactive route missing dataset/app bootstrap`);
  } else if (html.includes('data-dataset-url=') || html.includes('/assets/app.js')) {
    errors.push(`${route}: non-tool route should not bootstrap the dataset app`);
  }
}

const home = pages.get("/");
const combos = pages.get("/combos/");
const chain = pages.get("/chain/");
const guide = pages.get("/palcalc/");
const breedingGuide = pages.get("/guide/");
const production = home?.html.includes('data-build="production"');

// Exercise the generated browser code without contacting measurement providers.
// The check may run in a separate process without the build's environment.
const analyticsBundle = await readFile(join(root, "assets/analytics.js"), "utf8");
const settingsImport = 'import { analyticsTags } from "./site-settings.js";';
const analyticsEnabled = analyticsBundle.includes(settingsImport);
const deliveredSettings = await readFile(join(root, "assets/site-settings.js"), "utf8").catch((error) => {
  if (error.code !== "ENOENT") throw error;
  return null;
});
if (!/^G-[A-Z0-9]+$/.test(analyticsTags.ga4 || "") || !/^[a-z0-9]+$/i.test(analyticsTags.clarity || "") || !/^GTM-[A-Z0-9]+$/.test(analyticsTags.gtm || "")) {
  errors.push("analyticsTags: missing or invalid GA4, Clarity or GTM settings");
}
if (analyticsEnabled && !production) errors.push("preview build contains production analytics");
if (analyticsEnabled !== (deliveredSettings !== null)) errors.push("analytics bundle and browser settings delivery disagree");
if (deliveredSettings !== null && deliveredSettings !== await readFile(new URL("../src/site-settings.js", import.meta.url), "utf8")) {
  errors.push("browser analytics settings differ from the site's settings");
}
if (!analyticsEnabled && /googletagmanager\.com|clarity\.ms|cloudflareinsights\.com|createElement\("script"\)/.test(analyticsBundle)) {
  errors.push("disabled analytics bundle contains vendor loading code");
}
if (production && home.html.includes("'unsafe-inline'")) errors.push("production analytics must not require inline scripts");

function exerciseAnalytics(tags, build) {
  const scripts = [];
  const window = {};
  const document = {
    documentElement: { dataset: { build } },
    addEventListener() {},
    createElement(tag) {
      return { tag, attributes: {}, setAttribute(name, value) { this.attributes[name] = value; } };
    },
    head: { appendChild(script) { scripts.push(script); } }
  };
  const source = analyticsBundle.replace(settingsImport, "");
  // A second evaluation with the same window must not register vendor tags twice.
  for (let attempt = 0; attempt < 2; attempt++) {
    runInNewContext(source, { window, document, analyticsTags: tags, URLSearchParams, location: { search: "" } }, { timeout: 1000 });
  }
  if (typeof window.pbcTrack !== "function") errors.push("shared measurement helper missing");
  if (scripts.some((script) => script.tag !== "script" || !script.async || script.text || script.textContent || script.innerHTML)) {
    errors.push("analytics must append asynchronous external scripts without executable text");
  }
  return { window, scripts };
}

const measured = exerciseAnalytics(analyticsTags, "production");
const expectedSources = analyticsEnabled ? [
  `https://www.googletagmanager.com/gtag/js?id=${analyticsTags.ga4}`,
  `https://www.clarity.ms/tag/${analyticsTags.clarity}`,
  `https://www.googletagmanager.com/gtm.js?id=${analyticsTags.gtm}`
] : [];
if (analyticsEnabled && analyticsTags.cloudflare) expectedSources.push("https://static.cloudflareinsights.com/beacon.min.js");
if (analyticsEnabled && analyticsTags.plausible?.src && analyticsTags.plausible.domain) expectedSources.push(analyticsTags.plausible.src);
if (JSON.stringify(measured.scripts.map((script) => script.src)) !== JSON.stringify(expectedSources)) {
  errors.push("/: generated analytics vendor URLs, configuration or initialization count incorrect");
}
for (const build of ["fixture", "candidate", "development"]) {
  const preview = exerciseAnalytics(analyticsTags, build);
  if (preview.scripts.length || preview.window.dataLayer || preview.window.clarity) errors.push(`${build}: analytics must remain inactive`);
}
if (analyticsEnabled) {
  const { dataLayer, clarity } = measured.window;
  if (dataLayer?.length !== 3 || dataLayer[0][0] !== "js" || !Number.isFinite(dataLayer[0][1]?.getTime?.())
    || dataLayer[1][0] !== "config" || dataLayer[1][1] !== analyticsTags.ga4
    || dataLayer[2].event !== "gtm.js" || !Number.isFinite(dataLayer[2]["gtm.start"])) {
    errors.push("/: GA4 configuration or GTM startup queue incorrect");
  }
  if (typeof clarity !== "function") errors.push("/: Clarity bootstrap missing");
  else {
    clarity("event", "check");
    if (clarity.q?.[0]?.[1] !== "check") errors.push("/: Clarity queue incorrect");
  }
  const empty = exerciseAnalytics({}, "production");
  if (empty.scripts.length || empty.window.dataLayer || empty.window.clarity) errors.push("unconfigured providers must remain inactive");
  const optional = { cloudflare: "test-token", plausible: { src: "/test-provider.js", domain: "example.test" } };
  const { scripts } = exerciseAnalytics(optional, "production");
  if (scripts.length !== 2 || scripts[0]?.src !== "https://static.cloudflareinsights.com/beacon.min.js"
    || scripts[0]?.attributes["data-cf-beacon"] !== JSON.stringify({ token: optional.cloudflare })
    || scripts[1]?.src !== optional.plausible.src || scripts[1]?.attributes["data-domain"] !== optional.plausible.domain) {
    errors.push("optional analytics provider sources or attributes incorrect");
  }
  for (const plausible of [{ domain: "example.test" }, { src: "/test-provider.js" }]) {
    if (exerciseAnalytics({ plausible }, "production").scripts.length) errors.push("incomplete Plausible settings must not load a script");
  }
}

const palcalcUrl = `${origin}/palcalc/`;
const sitemapLocations = [...sitemap.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/g)].map((match) => match[1]);
if (production) {
  if (sitemapLocations.filter((url) => url === palcalcUrl).length !== 1) errors.push("/palcalc/: expected exactly one production sitemap entry");
} else if (sitemapLocations.length) {
  errors.push("non-production sitemap must be empty");
}

function requireTopics(label, value, patterns) {
  for (const pattern of patterns) {
    if (!pattern.test(value)) errors.push(`${label}: missing topic ${pattern}`);
  }
}
if (guide) {
  for (const field of ["title", "h1", "description", "canonical"]) {
    if (!guide[field]) { errors.push(`/palcalc/: expected one nonempty ${field}`); continue; }
    for (const [route, page] of pages) {
      if (route !== "/palcalc/" && guide[field].toLowerCase() === page[field].toLowerCase()) errors.push(`/palcalc/: duplicate ${field} with ${route}`);
    }
  }
  if (guide.canonical !== palcalcUrl || guide.ogUrl !== palcalcUrl) errors.push(`/palcalc/: canonical and og:url must be ${palcalcUrl}`);
  if (guide.robots !== (production ? "index,follow" : "noindex,nofollow")) errors.push("/palcalc/: incorrect robots metadata for build mode");
  for (const field of ["title", "h1", "description"]) requireTopics(`/palcalc/ ${field}`, guide[field], [/\bPalCalc\b/i]);
  if (!guide.links.includes("https://github.com/tylercamp/palcalc")) errors.push("/palcalc/: missing upstream project link in main content");
  const headings = [...guide.main.matchAll(/<h2\b[^>]*>([\s\S]*?)<\/h2>/gi)].map((match) => text(match[1]));
  const expected = ["Looking for PalCalc?", "What you need for each route", "One target, two ways to plan", "Check the first pair in your browser", "Why game and project versions differ"];
  if (JSON.stringify(headings) !== JSON.stringify(expected)) errors.push("/palcalc/: missing or out-of-order comparison headings");
  requireTopics("/palcalc/ decision guide", text(guide.main), [/\bpal calc\b/i, /browser/i, /independent|unofficial|not affiliated/i, /pinned|revision/i, /dataset|breeding tables/i, /parent/i, /offspring|child/i]);
  requireTopics("/palcalc/ troubleshooting", guide.faq, [/version|patch|revision/i, /gender|variant|exclusion/i]);
}

// A preselected example URL is not a substitute for a clean contextual link.
// Fragments are allowed only if they resolve on the generated destination.
const guides = ["/how-to-use/", "/guide/breeding-basics/"];
const requiredLinks = new Map([
  ["/", ["/palcalc/", ...guides, "/chain/"]],
  ["/palcalc/", ["/", "/chain/", ...guides]],
  ["/how-to-use/", ["/palcalc/"]],
  ["/guide/breeding-basics/", ["/palcalc/", "/"]],
  ["/guide/", guides],
  ["/chain/", ["/", ...guides]],
  ["/combos/", [...guides, "/chain/"]]
]);
if (production) {
  requiredLinks.get("/").push(anubisPath);
  requiredLinks.get("/combos/").push(anubisPath);
  requiredLinks.set(anubisPath, ["/", ...guides, "/data-sources/"]);
  requiredLinks.get("/palcalc/").push(checksPath);
  requiredLinks.set("/guide/", [...guides, checksPath]);
  requiredLinks.set(checksPath, ["/", ...guides, "/data-sources/"]);
}
function linkProblem(links, destination, unique = false) {
  const matches = links.filter((href) => href.split("#")[0] === destination);
  if (!matches.length) return "missing contextual link";
  if (unique && matches.length > 1) return "redundant contextual links";
  const target = pages.get(destination);
  if (!target) return "missing generated destination";
  for (const href of matches) {
    const fragment = href.split("#")[1];
    if (fragment && !target.html.includes(`id="${fragment}"`)) return `missing fragment #${fragment}`;
  }
}
for (const [route, destinations] of requiredLinks) {
  const page = pages.get(route);
  if (!page) continue;
  for (const destination of destinations) {
    const unique = ["/guide/", "/chain/", "/combos/"].includes(route) && guides.includes(destination);
    const problem = linkProblem(page.links, destination, unique);
    if (problem) errors.push(`${route}: ${problem} to ${destination}`);
  }
}

for (const destination of guides) {
  const sources = [...requiredLinks.keys()].filter((route) => route !== destination && pages.has(route)
    && !linkProblem(pages.get(route).links, destination, true));
  if (sources.length < 3) errors.push(`${destination}: expected at least three distinct contextual source pages`);
}

for (const route of ["/", "/guide/", "/chain/", "/combos/", ...guides]) {
  const page = pages.get(route);
  if (!page) continue;
  const canonical = `${origin}${route}`;
  if (page.canonical !== canonical || page.ogUrl !== canonical) errors.push(`${route}: expected clean self-canonical and og:url`);
  if (page.robots !== (production ? "index,follow" : "noindex,nofollow")) errors.push(`${route}: unexpected robots metadata`);
  if (production && !sitemapLocations.includes(canonical)) errors.push(`${route}: canonical missing from production sitemap`);
  if (!["/", "/guide/", "/chain/"].includes(route)) continue;
  const faqSchema = [...page.html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
    .flatMap((match) => { try { return JSON.parse(match[1])["@graph"] || []; } catch { return []; } })
    .find((item) => item["@type"] === "FAQPage");
  const visible = [...page.main.matchAll(/<details\b[^>]*><summary>([\s\S]*?)<\/summary><p>([\s\S]*?)<\/p><\/details>/gi)]
    .map((match) => [text(match[1]), text(match[2])]);
  const structured = faqSchema?.mainEntity.map((item) => [item.name, item.acceptedAnswer.text]);
  if (!visible.length || JSON.stringify(visible) !== JSON.stringify(structured)) errors.push(`${route}: visible FAQ and FAQPage differ`);
}
if (sitemapLocations.some((url) => new URL(url, origin).search || new URL(url, origin).hash)) errors.push("sitemap must not include calculator selection URLs");

// Only the PalCalc article and breeding guide may introduce the checks page.
// Count shared chrome too, but require each entry in editorial content.
for (const [route, page] of pages) {
  const entries = bodyLinks(page.html).filter((href) => {
    const url = new URL(href, origin);
    return url.origin === origin && url.pathname === checksPath;
  });
  const expected = production && ["/palcalc/", "/guide/"].includes(route) ? 1 : 0;
  if (entries.length !== expected || entries.some((href) => href !== checksPath)
    || (expected && page.links.filter((href) => href === checksPath).length !== 1)) {
    errors.push(`${route}: expected ${expected} clean contextual entry to ${checksPath}; no shared or frozen-page shortcuts`);
  }
}

function checkRecipeEvidence(page, evidence, delivered, specialSpec) {
  const expect = (condition, message) => { if (!condition) errors.push(`${checksPath}: ${message}`); };
  const canonical = `${origin}${checksPath}`;
  expect(sitemapLocations.filter((url) => url === canonical).length === 1, "expected exactly one production sitemap entry");
  // Re-read the delivered dataset and compare it with the repository pin.
  // Do not present the combined lookup as a separate exception index.
  if (evidence.ok !== true || evidence.publishable !== true) {
    errors.push(`${checksPath}: independent recipe verification blocked: ${evidence.diagnostics.join("; ")}`);
  }
  if (!page) return; // Missing static route is already a release failure.
  const { html, main, links } = page;
  expect(html.includes('<html lang="en" data-build="production"') && page.canonical === canonical
    && page.ogUrl === canonical && page.robots === "index,follow", "expected an English, indexable production page with self-canonical and og:url");
  expect(page.title === page.h1 && /Palworld 1\.0 Breeding Calculator/i.test(page.h1) && !!page.description,
    "missing calculator topic, title, H1 or description");
  expect(links.includes("/#calculator") && links.includes("#recipe-sources") && main.includes('id="recipe-sources"'),
    "missing clean calculator or source-section link");
  const prose = (source) => text(source.replace(/<\/?(?:strong|code|a)\b[^>]*>/gi, "")).replace(/&quot;/g, '"');
  const copy = prose(main);
  requireTopics(checksPath, copy, [/Required inputs: Choose both parents/i, /Decoded values: Breeding powers come from the roster/i,
    /Paldeck numbers identify species and variants/i, /one male and one female/i, /not a game patch/i,
    /variant suffixes/i, /different patch needs its own evidence/i, /missing or unrecognized/i, /do not reuse an earlier offspring/i]);
  if (evidence.ok !== true || evidence.publishable !== true) return;

  const { manifest, approval, sources, recipes, rankSample } = evidence;
  const { ordinary, special } = recipes;
  const versions = text(main.match(/<dl class="recipe-versions">([\s\S]*?)<\/dl>/)?.[1]);
  expect(versions === `Game version Palworld ${manifest.gameVersion} Dataset ${manifest.datasetVersion} Generated ${new Date(manifest.generatedAt).toISOString().slice(0, 10)} Verification ${manifest.verificationStatus}`
    && copy.includes(`Palworld ${manifest.gameVersion} · PalCalc ${approval.release} ·`)
    && copy.includes(`PalCalc ${approval.release}, commit ${approval.commit}, for Palworld ${manifest.gameVersion}.`)
    && copy.includes(manifest.sourceRevision), "edition, generated date, verification status, commit or source revision mismatch");
  const sections = main.split(/<h2\b[^>]*>/i);
  const section = (heading) => sections.find((part) => part.startsWith(`${heading}</h2>`)) || "";
  const normal = section("Ordinary pair: check the breeding powers");
  const exception = section("Special combination: check the exact pair");
  const references = section("Which version and tables are these checks based on?");
  const citation = (part, source, label) => expect(part.includes(`<a href="${source.url}">${label}</a>`),
    `missing or misattributed primary citation: ${label} (${source.url})`);
  for (const source of [sources.roster, sources.pairings]) {
    citation(references, source, `${source.path} — ${source.table} table`);
  }
  citation(normal, sources.roster, "PalCalc v1.22.0 Pals table");
  citation(normal, sources.pairings, "PalCalc v1.22.0 Breeding table");
  citation(normal, rankSample, "Palworld Tools sample");
  citation(exception, sources.pairings, "PalCalc v1.22.0 Breeding table");
  expect(!/original special-combination table|unique closest match|offspring eligibility rule|special-combination priority rule/i.test(copy),
    "unsubstantiated upstream rule or exception-index claim");
  requireTopics(`${checksPath} primary tables`, prose(references), [/InternalName/, /BreedingPower/, /ChildInternalName/]);

  const cards = [...main.matchAll(/<section\b[^>]*\sdata-recipe="([^"]+)"[^>]*>([\s\S]*?)<\/section>/g)];
  const forward = links.filter((href) => {
    const url = new URL(href, origin);
    return url.pathname === "/" && !!url.search;
  });
  expect(cards.length === 2 && forward.length === 2 && (main.match(/\sdata-recipe-forward=/g) || []).length === 2,
    "expected exactly two classified cards and two prefilled calculator links");
  const names = [];
  for (const [index, kind] of ["ordinary", "special"].entries()) {
    const recipe = recipes[kind];
    const { parentA: a, parentB: b } = recipe.requiredInputs;
    const child = recipe.lookup.child;
    const name = `${a.name} + ${b.name} → ${child.name}`;
    names.push(name);
    const card = cards[index]?.[2] || "";
    const heading = kind === "ordinary" ? "Ordinary pair" : "Special combination";
    const pinnedExample = kind === "ordinary" ? name === "Lamball + Nitewing → Kelpsea"
      : specialSpec.firstPairCount === 1 && specialSpec.targetNames.includes(child.name);
    expect(pinnedExample && recipe.kind === kind && recipe.calculation.method === "verified-pair-lookup" && recipe.expected.id === child.id
      && recipe.lookup.verificationStatus === "verified" && cards[index]?.[1] === kind
      && text(card.match(/<h2\b[^>]*>([\s\S]*?)<\/h2>/)?.[1]) === heading,
      `${kind}: classification, independent child or heading mismatch`);
    expect(text(card.match(/<p class="recipe-outcome">([\s\S]*?)<\/p>/)?.[1]) === name
      && text(card.match(/<dl class="recipe-identities">([\s\S]*?)<\/dl>/)?.[1]) === `Parent 1 ${a.name} · #${a.paldexNo} Parent 2 ${b.name} · #${b.paldexNo} Expected offspring ${child.name} · #${child.paldexNo}`,
      `${kind}: expected exact parent variants and offspring ${name}`);
    const href = `/?${new URLSearchParams({ mode: "parents", parentA: a.slug, parentB: b.slug })}#calculator`;
    const cardLinks = bodyLinks(card);
    expect(recipe.href === href && forward[index] === href && cardLinks.length === 1 && cardLinks[0] === href
      && card.includes(`data-recipe-forward="${kind}"`) && text(card).includes(`Check the ${kind} pair in the calculator`),
      `${kind}: expected one exact prefill ${href}`);
  }
  expect(ordinary.expected.id !== special.expected.id, "the two replacement checks require distinct offspring");
  const { parentA: a, parentB: b } = ordinary.requiredInputs;
  const { parentAPower: x, parentBPower: y, childPower, unit } = ordinary.decoded;
  const calc = ordinary.calculation;
  const normalCopy = prose(normal);
  const equation = (part) => text(part.match(/<p class="recipe-equation">([\s\S]*?)<\/p>/)?.[1]);
  expect(unit === "breeding-power points" && calc.unit === unit && x === 3050 && y === 2560 && calc.mean === 2805
    && Number.isSafeInteger(childPower) && childPower >= 0 && 2 * calc.mean === x + y
    && Math.abs(childPower - calc.mean) === calc.distance
    && normalCopy.includes(`The roster gives ${a.name} ${x} and ${b.name} ${y} ${unit}.`)
    && equation(normal) === `(${x} + ${y}) ÷ 2 = ${calc.mean} ${unit}`
    && normalCopy.includes(`${ordinary.lookup.child.name} has ${childPower} ${unit}. Its distance from the mean is ${calc.distance} ${unit}.`)
    && normalCopy.includes(`${calc.mean} × 2 = ${x + y} ${unit}.`)
    && normalCopy.includes(`${rankSample.sourceId} confirms the two parent powers only.`)
    && normalCopy.includes("not a prediction of the child") && normalCopy.includes(names[0]),
    "ordinary: incorrect recorded offspring, sampled powers, units, arithmetic or cross-check scope");
  const specialCopy = prose(exception);
  expect(special.lookup.parentAGender === "WILDCARD" && special.lookup.parentBGender === "WILDCARD"
    && specialCopy.includes(`Look up ${special.requiredInputs.parentA.name} + ${special.requiredInputs.parentB.name} in the PalCalc v1.22.0 Breeding table.`)
    && equation(exception) === names[1] && specialCopy.includes("Both gender fields are WILDCARD.")
    && specialCopy.includes("rather than choosing a species by its average power")
    && specialCopy.includes("does not identify every exception"),
    "special: expected exact recorded pair, gender conditions and lookup boundary");
  // Independently count distinct non-circular pairs from the delivered rows,
  // without using the reverse engine or its synthetic same-species shortcut.
  for (const recipe of [ordinary, special]) {
    const target = recipe.expected.id;
    const firstRows = delivered.combinations.filter((row) => row.childId === target
      && row.parentAId !== target && row.parentBId !== target && row.parentAId !== row.parentBId);
    const firstPairs = new Set(firstRows.map((row) => [row.parentAId, row.parentBId].sort().join(":")));
    const count = firstPairs.size;
    if (recipe.kind === "special") {
      const { parentA, parentB } = recipe.requiredInputs;
      const row = firstRows[0];
      expect(firstRows.length === 1 && row.parentAId === parentA.id && row.parentBId === parentB.id
        && row.verificationStatus === "verified" && row.parentAGender === "WILDCARD" && row.parentBGender === "WILDCARD"
        && specialCopy.includes(`To hatch your first ${recipe.expected.name}, use ${parentA.name} + ${parentB.name}.`),
        "special: expected the sole verified first-hatch record and its exact parents");
    } else {
      expect(count > 1, "ordinary: expected multiple distinct first-hatch pairs");
    }
    const label = `${count.toLocaleString("en-US")} distinct parent ${count === 1 ? "pair" : "pairs"}`;
    const prefix = recipe.kind === "ordinary" ? "the table lists" : "it lists";
    expect(count > 0 && recipe.calculation.firstPairCount === count
      && specialCopy.includes(`For a first ${recipe.expected.name}, ${prefix} ${label}.`),
      `${recipe.kind}: first-egg pair count differs from the delivered table`);
  }
  const graph = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
    .flatMap((match) => { try { return JSON.parse(match[1])["@graph"] || []; } catch { return []; } });
  const lists = graph.filter((item) => item["@type"] === "ItemList");
  const items = lists[0]?.itemListElement;
  expect(graph.some((item) => item["@type"] === "Article" && item.mainEntityOfPage === canonical)
    && lists.length === 1 && Array.isArray(items) && items.length === 2
    && names.every((name, index) => items[index]?.position === index + 1 && items[index]?.name === name),
    "structured recipe list must match both independently checked outcomes");
}

if (production) {
  const robots = await readFile(join(root, "robots.txt"), "utf8");
  if (!/^User-agent:\s*\*\s*$/im.test(robots) || !/^Allow:\s*\/\s*$/im.test(robots)
    || /^Disallow:[ \t]*\//im.test(robots) || !robots.includes(`Sitemap: ${origin}/sitemap.xml`)) {
    errors.push(`${checksPath}: production robots.txt must allow crawling and identify the sitemap`);
  }
  const deliveredPath = join(root, "assets/dataset.json");
  const delivered = JSON.parse(await readFile(deliveredPath, "utf8"));
  const recipeCopy = JSON.parse(await readFile(new URL("../content/breeding-1-0-checks.json", import.meta.url), "utf8"));
  checkRecipeEvidence(pages.get(checksPath), loadBreedingEvidence(deliveredPath), delivered, recipeCopy.evidence.special);
}

// Negative control: remove only the article link, leaving the real shared
// navigation and footer intact. Never modify the generated files on disk.
if (chain) {
  const navOnly = chain.html.replace(/<main\b[^>]*>[\s\S]*?<\/main>/i, (main) => main.replaceAll('href="/how-to-use/"', 'data-removed-link="/how-to-use/"'));
  if (linkProblem(describePage(navOnly).links, "/how-to-use/") !== "missing contextual link") {
    errors.push("contextual link negative control failed: shared navigation must not satisfy /chain/ → /how-to-use/");
  }
}

if (home) {
  const identity = "Palworld Breeding Calculator 1.0";
  if (home.h1 !== identity) errors.push(`/: H1 must retain ${identity}`);
  requireTopics("/ title", home.title, [/Palworld Breeding Calculator 1\.0/i, /offspring/i, /parents/i]);
  requireTopics("/ description", home.description, [/two parents/i, /offspring/i, /target/i, /parent pairs/i, /PalCalc/i]);
  requireTopics("/ source disclosure", text(home.main), [/independent, unofficial/i, /normalized from PalCalc/i, /not the PalCalc app/i]);
  const lookups = [/parent/i, /offspring|child|egg/i, /target/i, /partner|one parent/i, /chain|route/i];
  requireTopics("/ visible FAQ", home.faq, [/Palworld 1\.0 breeding calculator/i, /game (?:data|version)|roster/i, ...lookups]);
  const formAt = home.html.indexOf("data-parents-form");
  if (formAt < 0 || formAt > home.html.indexOf('href="/palcalc/"', home.html.indexOf("<main"))) errors.push("/: parent calculator must precede the PalCalc guide link");
}
if (combos) {
  const expected = [
    "Find a partner for a Pal you own",
    "Can Dinossom Lux breed Nyafia?",
    "Check the same pair from Nyafia’s parent list",
    "Which pair can you use?",
    "Can you breed the missing parent?",
    "Check another pair or plan a chain."
  ];
  const headings = [...combos.main.matchAll(/<h2\b[^>]*>([\s\S]*?)<\/h2>/gi)].map((match) => text(match[1]));
  const start = headings.indexOf(expected[0]);
  if (start < 0 || expected.some((heading, index) => headings[start + index] !== heading || headings.lastIndexOf(heading) !== start + index)) errors.push("/combos/: missing, repeated or out-of-order partner walkthrough headings");
  const missingAt = combos.main.indexOf(`<h2>${expected[4]}</h2>`);
  const nextAt = combos.main.indexOf(`<h2>${expected[5]}</h2>`);
  const faqAt = combos.main.indexOf("<h2>Combo lookup FAQ</h2>");
  const nextLinks = bodyLinks(combos.main.slice(nextAt, faqAt));
  if (missingAt <= combos.main.indexOf("data-one-result") || faqAt <= nextAt || !nextLinks.includes("/#calculator") || !nextLinks.includes("/chain/")) {
    errors.push("/combos/: missing-parent guidance must follow the tool and link to the calculator and Chain Planner before the FAQ");
  }
  requireTopics("/combos/ walkthrough", text(combos.main), [/Palworld breeding combos/i, /Palworld breeding combos 1\.0/i, /breeding partners for one Pal/i]);
  for (const attr of ["data-target-select", "data-run-target", "data-target-result", "data-one-parent", "data-run-one-parent", "data-one-result"]) {
    if (!combos.main.includes(attr)) errors.push(`/combos/: missing lookup control ${attr}`);
  }
  if (production) {
    const links = combos.links.filter((href) => href.startsWith("/combos/?")).map((href) => new URL(href, origin));
    const parentLink = links.find((url) => url.searchParams.get("mode") === "one-parent");
    const targetLink = links.find((url) => url.searchParams.get("mode") === "target");
    const data = JSON.parse(await readFile(join(root, "assets/dataset.json"), "utf8"));
    const parent = data.pals.find((pal) => pal.slug === parentLink?.searchParams.get("parent"));
    const target = data.pals.find((pal) => pal.slug === targetLink?.searchParams.get("target"));
    const byId = new Map(data.pals.map((pal) => [pal.id, pal]));
    const copy = text(combos.main);
    const missingSection = combos.main.slice(missingAt, nextAt);
    const missingLinks = bodyLinks(missingSection).map((href) => new URL(href, origin));
    const missingTarget = missingLinks.find((url) => url.pathname === "/combos/" && url.hash === "#combo-lookup" && url.searchParams.get("mode") === "target");
    const missing = data.pals.find((pal) => pal.slug === missingTarget?.searchParams.get("target"));
    const agrees = parent?.name === "Dinossom Lux" && target?.name === "Nyafia" && data.combinations.some((row) => {
      if (row.childId !== target.id || row.parentAGender !== "WILDCARD" || row.parentBGender !== "WILDCARD") return false;
      if (row.parentAId !== parent.id && row.parentBId !== parent.id) return false;
      const partner = byId.get(row.parentAId === parent.id ? row.parentBId : row.parentAId);
      return partner?.breedable && partner.id === missing?.id && copy.includes(`${parent.name} + ${partner.name} → ${target.name}`)
        && text(missingSection).includes(`+ ${partner.name} → ${target.name}`)
        && missingLinks.some((url) => url.href === parentLink.href);
    });
    if (!agrees) errors.push("/combos/: published Dinossom Lux partner and Nyafia lookup links must agree with the generated data");
    if (agrees) {
      const sources = buildParentPairs({ targetId: missing.id, pals: data.pals, combinations: data.combinations })
        .filter((pair) => pair.parentAGender === "WILDCARD" && pair.parentBGender === "WILDCARD"
          && [pair.parentA, pair.parentB].every((pal) => pal?.breedable && pal.id !== missing.id && pal.id !== target.id));
      if (sources.length && !sources.some((pair) => text(missingSection).includes(`${pair.parentA.name} + ${pair.parentB.name} → ${missing.name}`))) {
        errors.push("/combos/: missing-parent example must match a non-circular reverse lookup result");
      }
    }
  }
}
if (chain) {
  const intent = [/\bown(?:ed)?\b|palbox/i, /target|goal/i, /chain|route|path|steps?/i];
  if (chain.title !== "Palworld Breeding Chain Calculator | Plan From Your Palbox") errors.push("/chain/: unexpected title");
  if (chain.description !== "Choose a target and add the Pals you own. See which offspring to keep as the next parent, or follow a two-step example to breed Felbat.") errors.push("/chain/: unexpected meta description");
  requireTopics("/chain/ example FAQ", chain.faq, [/hatch/i, /original target/i, /temporary/i, /saved selection/i]);
  requireTopics("/chain/ opening", chain.lead, intent);
  requireTopics("/chain/ visible FAQ", chain.faq, [...intent, /gender|exclusion|constraint/i, /generation|limit|no route/i]);
  requireTopics("/chain/ search limits", text(chain.main), [/gender/i, /generation/i, /eggs|cake|traits/i]);
}

if (breedingGuide) {
  if (breedingGuide.title !== "Palworld 1.0 Breeding Calculator Guide: When Gender Matters") errors.push("/guide/: unexpected title");
  if (breedingGuide.description !== "See why Katress and Wixen can hatch either Katress Ignis or Wixen Noct. Match the parents’ genders, then check the pair in the calculator.") errors.push("/guide/: unexpected meta description");
  for (const field of production ? ["faq"] : ["lead", "faq"]) {
    requireTopics(`/guide/ ${field}`, breedingGuide[field], [/(?:Palworld |Calculator )1\.0/i, /ordinary/i, /special/i, /gender/i]);
  }
}

// Resolve the published example against the actual generated data rather
// than pinning display names, a README revision or a particular sentence.
if (production && home && guide && chain && breedingGuide) {
  const dataFile = join(root, "assets/dataset.json");
  const dataset = JSON.parse(await readFile(dataFile, "utf8"));
  const revision = dataset.manifest?.sourceRevision;
  if (!revision || !text(guide.main).includes(revision)) errors.push("/palcalc/: active source revision missing from guide");

  // Compare the published guide with the approved refresh, not the older README pin.
  const evidence = async (path) => JSON.parse(await readFile(new URL(`../data/${path}`, import.meta.url), "utf8"));
  const [approval, ledger, samples] = await Promise.all([
    evidence("approvals/owner-dataset-update-2026-10-04.json"),
    evidence("source-ledger/palcalc-v1.22.0.candidate.json"),
    evidence("verification/cross-source-samples.json")
  ]);
  const release = ledger.datasetVersion.split("-").at(-1);
  const approvedVersion = `${ledger.datasetVersion}-owner-approved-${approval.approvedAt.slice(0, 10).replaceAll("-", "")}`;
  const sourceTables = ledger.sources.filter((source) => /\/PalCalc\.Model\/(db|breeding)\.json$/.test(source.locator));
  const sourceCommit = sourceTables[0]?.revision.match(/commit ([a-f0-9]{40})/)?.[1];
  const { gameVersion, datasetVersion, verificationStatus } = dataset.manifest;
  const rosterSample = samples.sources.find((source) => source.sourceId === "palworld-tools-build-24088745");
  const openingSection = breedingGuide.main.match(/<section id="guide-opening"[^>]*>([\s\S]*?)<\/section>/);
  const intro = openingSection?.[1] || "";
  const laterBody = openingSection ? breedingGuide.main.slice(openingSection.index + openingSection[0].length) : breedingGuide.main;
  const laterGuide = { main: laterBody, links: bodyLinks(laterBody) };
  const [, coverage = "", worked = ""] = laterBody.split(/<h2\b[^>]*>/i);
  const relationship = "Lamball + Nitewing → Kelpsea";
  if (ledger.review.status !== "verified" || verificationStatus !== "verified" || datasetVersion !== approvedVersion
    || !approval.updateScope.basis.includes(`to ${release}`) || sourceTables.length !== 2
    || !sourceTables.every((source) => source.revision.startsWith(`${release} `) && source.revision === sourceTables[0].revision)
    || !(revision?.includes(release) || (sourceCommit && revision?.includes(sourceCommit)))
    || !/^1\.0\b/.test(gameVersion) || !rosterSample?.independenceNote.includes("1.0 calculator")
    || !["Lamball", "Nitewing"].every((name) => {
      const sample = rosterSample.assertions.find((row) => row.name === name);
      return sample && dataset.pals.some((pal) => pal.name === name && pal.breedingPower === sample.breedingPower
        && Number(pal.paldexNo) === Number(sample.paldexNo));
    })) errors.push("/guide/: game or source metadata disagrees with the approved dataset and verification evidence");
  if (!coverage.startsWith("Which game version does the calculator cover?</h2>")
    || !text(coverage).includes(`Palworld ${gameVersion}`) || !text(coverage).includes(`PalCalc ${release}`)
    || !/source, not a Palworld patch/i.test(text(coverage)) || !bodyLinks(coverage).includes("/data-sources/")
    || !worked.startsWith(`Check ${relationship}</h2>`) || text(breedingGuide.main).split(relationship).length !== 2
    || !text(worked).includes("Palworld 1.0 breeding calculator")) {
    errors.push("/guide/: expected version coverage and source distinction followed by one Kelpsea example");
  }
  const examples = guide.links.filter((href) => href.startsWith("/")).map((href) => new URL(href, origin));
  const pair = examples.find((url) => url.pathname === "/" && url.searchParams.get("mode") === "parents");
  const reverse = examples.find((url) => url.pathname === "/combos/" && url.searchParams.has("target"));
  const bySlug = new Map(dataset.pals.map((pal) => [pal.slug, pal]));
  const byId = new Map(dataset.pals.map((pal) => [pal.id, pal]));
  const name = (id) => byId.get(id)?.name;
  const anyOrder = (row, a, b) => (row.parentAId === a && row.parentBId === b) || (row.parentAId === b && row.parentBId === a);
  const reverseRows = (targetId) => buildParentPairs({ targetId, pals: dataset.pals, combinations: dataset.combinations });
  const exampleUrls = (page) => page.links.filter((href) => href.startsWith("/")).map((href) => new URL(href, origin));
  const hasParams = (url, keys) => [...url.searchParams.keys()].sort().join(",") === [...keys].sort().join(",");
  function pairRows(url) {
    if (url.pathname !== "/" || url.hash !== "#calculator" || url.searchParams.get("mode") !== "parents"
      || !hasParams(url, ["mode", "parentA", "parentB"])) return [];
    const a = bySlug.get(url.searchParams.get("parentA"));
    const b = bySlug.get(url.searchParams.get("parentB"));
    if (!a?.breedable || !b?.breedable || a.id === b.id) return [];
    return dataset.combinations.filter((row) => anyOrder(row, a.id, b.id));
  }
  const parentA = bySlug.get(pair?.searchParams.get("parentA"));
  const parentB = bySlug.get(pair?.searchParams.get("parentB"));
  const child = bySlug.get(reverse?.searchParams.get("target"));
  const unrestricted = (row) => row.parentAGender === "WILDCARD" && row.parentBGender === "WILDCARD";
  const publishedTargets = (page) => exampleUrls(page).filter((url) => url.pathname === "/combos/" && url.hash === "#combo-lookup"
    && url.searchParams.get("mode") === "target" && hasParams(url, ["mode", "target"]))
    .map((url) => bySlug.get(url.searchParams.get("target"))?.id);
  const hasReverse = (row) => reverseRows(row.childId).some((candidate) => candidate.parentAId === row.parentAId
    && candidate.parentBId === row.parentBId && candidate.parentAGender === row.parentAGender && candidate.parentBGender === row.parentBGender);
  const pairLinks = (page) => exampleUrls(page).filter((url) => url.pathname === "/" && url.searchParams.has("parentA"));
  const displays = (page, row, gendered = false) => {
    const left = `${name(row.parentAId)}${gendered ? ` (${row.parentAGender.toLowerCase()})` : ""}`;
    const right = `${name(row.parentBId)}${gendered ? ` (${row.parentBGender.toLowerCase()})` : ""}`;
    return [left + " + " + right, right + " + " + left]
      .some((parents) => text(page.main).includes(`${parents} → ${name(row.childId)}`));
  };
  const specialIndex = dataset.specialCombinations || [];
  const indexedSpecial = (row) => specialIndex.some((special) => anyOrder(special, row.parentAId, row.parentBId));
  const leadMarkup = breedingGuide.main.match(/<p class="lede">([\s\S]*?)<\/p>/i)?.[1] || "";
  const introHeadings = [...intro.matchAll(/<h2>([\s\S]*?)<\/h2>/gi)].map((match) => text(match[1]));
  const expectedIntroHeadings = ["Can swapping the input order change what hatches?", "Katress + Wixen: match each parent’s gender to the offspring", "Check this pair in the calculator"];
  const prose = [text(leadMarkup), ...[...intro.matchAll(/<p>([\s\S]*?)<\/p>/gi)].map((match) => text(match[1]))].join(" ");
  const wordCount = prose.match(/\b[A-Za-z]+(?:[’'-][A-Za-z]+)*\b/g)?.length || 0;
  const leadLinks = bodyLinks(leadMarkup);
  const prefill = leadLinks.length === 1 ? new URL(leadLinks[0], origin) : null;
  const katress = dataset.pals.find((pal) => pal.name === "Katress");
  const wixen = dataset.pals.find((pal) => pal.name === "Wixen");
  const records = dataset.combinations.filter((row) => anyOrder(row, katress?.id, wixen?.id));
  const displayGender = (value) => value[0] + value.slice(1).toLowerCase();
  const expectedCells = records.map((row) => {
    const katressFirst = row.parentAId === katress.id;
    return [displayGender(katressFirst ? row.parentAGender : row.parentBGender),
      displayGender(katressFirst ? row.parentBGender : row.parentAGender), name(row.childId)];
  });
  const table = intro.match(/<tbody>([\s\S]*?)<\/tbody>/i)?.[1] || "";
  const cells = [...table.matchAll(/<tr>([\s\S]*?)<\/tr>/gi)].map((record) =>
    [...record[1].matchAll(/<td>([\s\S]*?)<\/td>/gi)].map((match) => text(match[1])));
  const rowsKey = (rows) => JSON.stringify(rows.map((row) => row.join("|")).sort());
  const introLinks = bodyLinks(intro);
  const targets = introLinks.filter((href) => href.startsWith("/?")).map((href) => new URL(href, origin));
  if (!openingSection || !/^No\./.test(text(leadMarkup)) || JSON.stringify(introHeadings) !== JSON.stringify(expectedIntroHeadings) || wordCount < 800) {
    errors.push("/guide/: expected an answer-first introduction, three ordered headings and at least 800 words of prose");
  }
  requireTopics("/guide/ introduction", prose, [/palworld 1\.0 breeding calculator/i, /palworld breeding calculator 1\.0/i,
    /breeding calculator palworld 1\.0/i, /Required inputs:/i, /Decoded values:/i, /categorical fields/i,
    /\(3050 \+ 2560\) ÷ 2 = 2805 breeding-power points/i]);
  if (!sourceCommit || !["db", "breeding"].every((file) => introLinks.includes(`https://github.com/tylercamp/palcalc/blob/${sourceCommit}/PalCalc.Model/${file}.json`))
    || !introLinks.includes(rosterSample?.url)) errors.push("/guide/: missing pinned roster and breeding tables or independent power sample");
  if (!prefill || prefill.origin !== origin || prefill.searchParams.get("parentA") !== katress?.slug
    || prefill.searchParams.get("parentB") !== wixen?.slug || pairRows(prefill).length !== 2
    || records.length !== 2 || rowsKey(cells) !== rowsKey(expectedCells)
    || !expectedCells.every(([a, b, child]) => text(leadMarkup).toLowerCase().includes(`${a} Katress with ${b} Wixen gives ${child}`.toLowerCase()))
    || records.some((row) => row.verificationStatus !== "verified" || !hasReverse(row))
    || targets.length !== 2 || records.some((row) => !targets.some((url) =>
      url.hash === "#calculator" && hasParams(url, ["mode", "target"]) && url.searchParams.get("mode") === "target"
      && url.searchParams.get("target") === byId.get(row.childId)?.slug))) {
    errors.push("/guide/: lead, prefill, side-by-side gender rows and target links must agree with both verified records");
  }
  const [ordinary, special] = pairLinks(laterGuide).map(pairRows);
  const workedLinks = bodyLinks(worked);
  const ordinaryLinks = bodyLinks(worked.match(/<p\b[^>]*>[\s\S]*?<\/p>/i)?.[0] || "");
  if (ordinaryLinks.length !== 2 || ordinaryLinks[0] !== workedLinks[0] || ordinaryLinks[1] !== checksPath) {
    errors.push(`/guide/: expected the prefilled Lamball + Nitewing calculator link and ${checksPath} in the same ordinary-pair paragraph`);
  }
  const workedUrls = workedLinks.filter((href) => href !== checksPath).map((href) => new URL(href, origin));
  const [forwardLookup, reverseLookup] = workedUrls;
  const kelpseaTargets = exampleUrls(breedingGuide).filter((url) => bySlug.get(url.searchParams.get("target"))?.name === "Kelpsea");
  const kelpsea = bySlug.get(reverseLookup?.searchParams.get("target"));
  const validGuideLookup = workedUrls.length === 2 && forwardLookup.origin === origin && reverseLookup.origin === origin
    && forwardLookup.href === pairLinks(laterGuide)[0]?.href
    && bySlug.get(forwardLookup.searchParams.get("parentA"))?.name === "Lamball"
    && bySlug.get(forwardLookup.searchParams.get("parentB"))?.name === "Nitewing"
    && reverseLookup.pathname === "/" && reverseLookup.hash === "#calculator"
    && hasParams(reverseLookup, ["mode", "target"]) && reverseLookup.searchParams.get("mode") === "target"
    && kelpseaTargets.length === 1 && kelpseaTargets[0].href === reverseLookup.href
    && kelpsea?.name === "Kelpsea" && ordinary?.length === 1 && ordinary[0].childId === kelpsea.id
    && hasReverse(ordinary[0]);
  if (!validGuideLookup) errors.push("/guide/: expected one prefilled homepage lookup per direction for Lamball, Nitewing and Kelpsea");
  const validSpecial = special?.length === 1 ? unrestricted(special[0]) && (indexedSpecial(special[0])
    || (!specialIndex.length && name(special[0].childId) === "Shadowbeak"
      && [name(special[0].parentAId), name(special[0].parentBId)].sort().join("+") === "Astegon+Kitsun"))
    : special?.length === 2 && !specialIndex.length && special[0].childId !== special[1].childId
      && special.every((row) => [name(row.parentAId), name(row.parentBId)].sort().join("+") === "Katress+Wixen")
      && special.map((row) => `${row.parentAGender}/${row.parentBGender}`).sort().join(",") === "FEMALE/MALE,MALE/FEMALE";
  if (pairLinks(laterGuide).length !== 2 || ordinary?.length !== 1 || !unrestricted(ordinary[0]) || indexedSpecial(ordinary[0])
    || !hasReverse(ordinary[0]) || !displays(laterGuide, ordinary[0]) || !validGuideLookup
    || !validSpecial || !special.every((row) => hasReverse(row) && displays(laterGuide, row, special.length === 2))
    || anyOrder(special[0], ordinary[0].parentAId, ordinary[0].parentBId)) {
    errors.push("/guide/: ordinary and special links must match distinct dataset pairs and their stated outcomes");
  }
  const anubisGuide = pages.get(anubisPath);
  if (anubisGuide) {
    const target = bySlug.get("anubis");
    const canonical = `${origin}${anubisPath}`;
    const copy = text(anubisGuide.main);
    for (const field of ["title", "description", "h1", "canonical"]) {
      if (!anubisGuide[field] || [...pages].some(([path, page]) => path !== anubisPath
        && page[field].toLowerCase() === anubisGuide[field].toLowerCase())) {
        errors.push(`${anubisPath}: missing or duplicate ${field}`);
      }
    }
    if (anubisGuide.canonical !== canonical || anubisGuide.ogUrl !== canonical || anubisGuide.robots !== "index,follow"
      || sitemapLocations.filter((url) => url === canonical).length !== 1 || !anubisGuide.html.includes('<html lang="en"')) {
      errors.push(`${anubisPath}: expected English, indexable self-canonical page with one sitemap entry`);
    }
    requireTopics(anubisPath, copy, [/how to breed Anubis in Palworld 1\.0/i, /Palworld 1\.0 breeding calculator/i,
      /Palbox/i, /exact variant/i, /one male and one female/i, /gender/i, /Breeding Farm/i, /Cake/i]);
    if (!target?.breedable || target.name !== "Anubis" || datasetVersion !== approvedVersion
      || ![datasetVersion, revision, `Palworld ${gameVersion}`, verificationStatus, dataset.manifest.generatedAt.slice(0, 10)].every((value) => copy.includes(value))
      || !sourceTables.some((source) => source.locator.endsWith("/breeding.json") && anubisGuide.links.includes(source.locator))) {
      errors.push(`${anubisPath}: target, active dataset or pinned source evidence missing`);
    }
    const targetLinks = exampleUrls(anubisGuide).filter((url) => url.searchParams.has("target"));
    const backward = targetLinks[0];
    if (targetLinks.length !== 1 || backward.pathname !== "/" || backward.hash !== "#calculator"
      || !hasParams(backward, ["mode", "target"]) || backward.searchParams.get("mode") !== "target"
      || backward.searchParams.get("target") !== target?.slug) errors.push(`${anubisPath}: invalid Anubis reverse lookup`);

    // editorialMain excludes navigation. Include the homepage shortcut nav here so its
    // original Anubis example cannot slip into the new guide in either parent order.
    const key = (row) => [row.parentAId, row.parentBId].sort().join(":");
    const homepageRows = bodyLinks(home.html).filter((href) => href.startsWith("/?"))
      .flatMap((href) => pairRows(new URL(href, origin)));
    const excluded = new Set(homepageRows.map(key));
    if (!homepageRows.some((row) => row.childId === target?.id)) errors.push("/: missing original Anubis shortcut pair");
    const cards = [...anubisGuide.main.matchAll(/<li class="anubis-recipe">([\s\S]*?)<\/li>/g)].map((match) => match[1]);
    const seen = new Set();
    const names = [];
    if (cards.length !== 3 || pairLinks(anubisGuide).length !== cards.length) errors.push(`${anubisPath}: expected three linked recipe rows`);
    for (const card of cards) {
      const links = bodyLinks(card);
      const url = new URL(links[0] || "/", origin);
      const rows = pairRows(url);
      const a = bySlug.get(url.searchParams.get("parentA"));
      const b = bySlug.get(url.searchParams.get("parentB"));
      const row = rows[0];
      if (links.length !== 1 || url.origin !== origin || rows.length !== 1 || !a || !b || !target
        || row.childId !== target.id || row.verificationStatus !== "verified" || !unrestricted(row) || !hasReverse(row)
        || [a, b].some((pal) => pal.id === target.id || pal.availability === "unavailable")
        || row.parentAId !== [a.id, b.id].sort()[0] || excluded.has(key(row)) || seen.has(key(row))) {
        errors.push(`${anubisPath}: invalid, ambiguous, repeated or homepage pair ${url.search}`);
        continue;
      }
      seen.add(key(row));
      const label = `${a.name} + ${b.name} → ${target.name}`;
      names.push(label);
      if (!text(card).includes(label) || !text(card).includes(`Paldeck #${a.paldexNo} + #${b.paldexNo}`)
        || !/one male, one female/i.test(text(card)) || !card.includes("data-anubis-forward")) {
        errors.push(`${anubisPath}: exact parent names, variant numbers or gender conditions differ for ${url.search}`);
      }
    }
    const schema = [...anubisGuide.html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
      .flatMap((match) => JSON.parse(match[1])["@graph"] || []);
    const items = schema.find((item) => item["@type"] === "ItemList")?.itemListElement;
    if (!schema.some((item) => item["@type"] === "Article" && item.mainEntityOfPage === canonical)
      || !schema.some((item) => item["@type"] === "BreadcrumbList") || seen.size !== 3
      || JSON.stringify(items?.map((item) => item.name)) !== JSON.stringify(names)) {
      errors.push(`${anubisPath}: structured data must match all three validated recipes`);
    }
  }
  const homePairs = pairLinks(home).map(pairRows);
  if (homePairs.length !== 1 || homePairs[0].length !== 1 || !unrestricted(homePairs[0][0]) || !hasReverse(homePairs[0][0])
    || !displays(home, homePairs[0][0]) || !publishedTargets(home).includes(homePairs[0][0].childId)) {
    errors.push("/: worked lookup must show the same relationship in both directions");
  }
  const preset = exampleUrls(chain).filter((url) => url.pathname === "/chain/" && url.searchParams.has("example"));
  if (preset.length !== 1 || preset[0].hash !== "#chain-planner" || preset[0].search !== "?example=two-step") {
    errors.push("/chain/: expected a standalone two-step preset without personal Palbox parameters");
  }
  if (!parentA || !parentB || !child || !dataset.combinations.some((row) => unrestricted(row) && row.childId === child.id
    && ((row.parentAId === parentA.id && row.parentBId === parentB.id) || (row.parentAId === parentB.id && row.parentBId === parentA.id)))) {
    errors.push("/palcalc/: worked pair and reverse lookup must agree with the generated dataset");
  } else {
    const lists = (page) => [...page.main.matchAll(/<ol\b[^>]*>([\s\S]*?)<\/ol>/gi)].map((match) => text(match[1]));
    const includesPair = (value) => [parentA, parentB, child].every((pal) => value.includes(pal.name));
    if (!lists(guide).some(includesPair)) errors.push("/palcalc/: missing worked example instructions for the linked pair");
    const starters = [parentA.id, parentB.id];
    const usesMiddle = (row) => starters.some((starter) => anyOrder(row, starter, child.id));
    const next = dataset.combinations.find((row) => unrestricted(row) && usesMiddle(row) && !starters.includes(row.childId)
      && row.childId !== child.id && byId.get(row.childId)?.breedable);
    const route = next && findShortestChain({ ownedIds: starters, targetId: next.childId, constraints: { excludeLegendary: false, excludeUnavailable: false }, pals: dataset.pals, combinations: dataset.combinations });
    if (!route?.ok || route.steps.length !== 2 || route.steps[0].childId !== child.id || !usesMiddle(route.steps[1])
      || !route.steps.every((row) => unrestricted(row) && hasReverse(row)) || !publishedTargets(chain).includes(child.id)
      || !lists(chain).some((value) => includesPair(value) && value.includes(name(route.steps[1].childId)))) {
      errors.push("/chain/: the preset must reproduce the published two-step route through the missing parent");
    } else if (name(route.steps[1].childId) !== "Felbat" || !route.steps.every((row) => displays(guide, row))) {
      errors.push("/palcalc/: the comparison must show both steps of the verified Felbat route");
    }
  }
}

if (errors.length) {
  console.error("SITE_CHECK_FAILED");
  for (const error of errors) console.error(`- ${error}`);
  process.exit(1);
}

console.log(JSON.stringify({
  status: production ? "pass" : "preview-only",
  htmlFiles: htmlFiles.length,
  breedingChecks: production ? "verified against approved launch records and sampled powers" : "not run: preview data cannot establish production recipe evidence"
}, null, 2));
