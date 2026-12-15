import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { runInNewContext } from "node:vm";
import { analyticsTags } from "../src/site-settings.js";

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

const interactiveRoutes = ["/", "/combos/", "/chain/"];
const staticRoutes = ["/palcalc/", "/how-to-use/", "/guide/", "/guide/breeding-basics/", "/data-sources/", "/about/", "/contact/", "/privacy/", "/terms/", "/disclaimer/", "/guide/breeding-formula/"];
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
  const expected = [
    "Looking for PalCalc?",
    "What you need for each route",
    "One target, two ways to plan",
    "Check the first pair in your browser",
    "Why game and project versions differ"
  ];
  const headings = [...guide.main.matchAll(/<h2\b[^>]*>([\s\S]*?)<\/h2>/gi)].map((match) => text(match[1]));
  if (headings.length !== expected.length || expected.some((heading, index) => heading !== headings[index])) errors.push("/palcalc/: incorrect comparison section headings or order");
  requireTopics("/palcalc/ search terms", text(guide.main), [/\bpalcalc\b/i, /\bpal calc\b/i]);
  if (!guide.links.includes("https://github.com/tylercamp/palcalc")) errors.push("/palcalc/: missing upstream project link in main content");
  requireTopics("/palcalc/ decision guide", text(guide.main), [/browser/i, /independent|unofficial|not affiliated/i, /pinned|revision/i, /dataset|breeding tables/i, /parent/i, /offspring|child/i]);
  requireTopics("/palcalc/ troubleshooting", guide.faq, [/version|patch|revision/i, /gender|variant|exclusion/i]);
}

// A preselected example URL is not a substitute for a clean contextual link.
// Fragments are allowed only if they resolve on the generated destination.
const guides = ["/how-to-use/", "/guide/breeding-basics/"];
const requiredLinks = new Map([
  ["/", ["/palcalc/", "/guide/breeding-basics/", "/chain/"]],
  ["/palcalc/", ["/", "/chain/", ...guides]],
  ["/how-to-use/", ["/palcalc/"]],
  ["/guide/breeding-basics/", ["/palcalc/", "/"]],
  ["/guide/", guides],
  ["/chain/", ["/", ...guides]],
  ["/combos/", [...guides, "/chain/"]]
]);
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
  if (home.title !== "Palworld Breeding Calculator 1.0 – Pairs & Palbox Chains") errors.push("/: incorrect calculator title");
  if (home.description !== "Check offspring, find parents or plan a breeding chain from Pals you own. This independent browser calculator uses breeding data from PalCalc.") errors.push("/: incorrect calculator description");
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
    "What if you’re missing a parent?"
  ];
  const headings = [...combos.main.matchAll(/<h2\b[^>]*>([\s\S]*?)<\/h2>/gi)].map((match) => text(match[1]));
  const start = headings.indexOf(expected[0]);
  if (start < 0 || expected.some((heading, index) => headings[start + index] !== heading)) errors.push("/combos/: missing or out-of-order partner walkthrough headings");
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
    const agrees = parent?.name === "Dinossom Lux" && target?.name === "Nyafia" && data.combinations.some((row) => {
      if (row.childId !== target.id || row.parentAGender !== "WILDCARD" || row.parentBGender !== "WILDCARD") return false;
      if (row.parentAId !== parent.id && row.parentBId !== parent.id) return false;
      const partner = byId.get(row.parentAId === parent.id ? row.parentBId : row.parentAId);
      return partner?.breedable && copy.includes(`${parent.name} + ${partner.name} → ${target.name}`)
        && copy.includes(`+ ${partner.name} → ${target.name}`);
    });
    if (!agrees) errors.push("/combos/: published Dinossom Lux partner and Nyafia lookup links must agree with the generated data");
  }
}
if (chain) {
  const intent = [/\bown(?:ed)?\b|palbox/i, /target|goal/i, /chain|route|path|steps?/i];
  if (chain.title !== "Palworld Breeding Chain Calculator | Plan From Your Palbox") errors.push("/chain/: incorrect planner title");
  if (chain.description !== "Choose a target and add the Pals you own. See which offspring to keep as the next parent, or follow a two-step example to breed Felbat.") errors.push("/chain/: incorrect planner description");
  requireTopics("/chain/ opening", chain.lead, intent);
  requireTopics("/chain/ visible FAQ", chain.faq, [...intent, /gender|exclusion|constraint/i, /generation|limit|no route/i]);
  requireTopics("/chain/ search limits", text(chain.main), [/gender/i, /generation/i, /eggs|cake|traits/i]);
}

// Resolve the published example against the generated data. Felbat is the
// editorial target; derive the parents and intermediate offspring from the data.
if (production && guide && chain) {
  const dataFile = join(root, "assets/dataset.json");
  const dataset = JSON.parse(await readFile(dataFile, "utf8"));
  const revision = dataset.manifest?.sourceRevision;
  if (!revision || !text(guide.main).includes(revision)) errors.push("/palcalc/: active source revision missing from guide");
  const examples = guide.links.filter((href) => href.startsWith("/")).map((href) => new URL(href, origin));
  const pair = examples.find((url) => url.pathname === "/" && url.searchParams.get("mode") === "parents");
  const reverse = examples.find((url) => url.pathname === "/combos/" && url.searchParams.has("target"));
  const bySlug = new Map(dataset.pals.map((pal) => [pal.slug, pal]));
  const parentA = bySlug.get(pair?.searchParams.get("parentA"));
  const parentB = bySlug.get(pair?.searchParams.get("parentB"));
  const child = bySlug.get(reverse?.searchParams.get("target"));
  const unrestricted = (row) => row.parentAGender === "WILDCARD" && row.parentBGender === "WILDCARD";
  if (!parentA || !parentB || !child || !dataset.combinations.some((row) => unrestricted(row) && row.childId === child.id
    && ((row.parentAId === parentA.id && row.parentBId === parentB.id) || (row.parentAId === parentB.id && row.parentBId === parentA.id)))) {
    errors.push("/palcalc/: worked pair and reverse lookup must agree with the generated dataset");
  } else {
    const lists = (page) => [...page.main.matchAll(/<ol\b[^>]*>([\s\S]*?)<\/ol>/gi)].map((match) => text(match[1]));
    const includesPair = (value) => [parentA, parentB, child].every((pal) => value.includes(pal.name));
    if (!lists(guide).some(includesPair)) errors.push("/palcalc/: missing worked example instructions for the linked pair");
    const byId = new Map(dataset.pals.map((pal) => [pal.id, pal]));
    const starters = [parentA.id, parentB.id];
    const followUps = dataset.combinations.filter((row) => unrestricted(row) && !starters.includes(row.childId) && row.childId !== child.id
      && ((row.parentAId === child.id && starters.includes(row.parentBId)) || (row.parentBId === child.id && starters.includes(row.parentAId))));
    const felbatSteps = followUps.filter((row) => byId.get(row.childId)?.name === "Felbat");
    const workedRoute = lists(chain).some((value) => includesPair(value) && felbatSteps.length && value.includes("Felbat"));
    if (!workedRoute) errors.push("/chain/: missing dataset-backed Felbat route using the first offspring as a later parent");
    const firstStep = `${parentA.name} + ${parentB.name} → ${child.name}`;
    const comparisonRoute = lists(guide).some((value) => value.includes(firstStep) && felbatSteps.some((row) => {
      const partnerId = row.parentAId === child.id ? row.parentBId : row.parentAId;
      const secondStep = `${child.name} + ${byId.get(partnerId).name} → Felbat`;
      return value.indexOf(secondStep) > value.indexOf(firstStep);
    }));
    if (!comparisonRoute) errors.push("/palcalc/: missing dataset-backed two-step route to Felbat");
  }
}

if (errors.length) {
  console.error("SITE_CHECK_FAILED");
  for (const error of errors) console.error(`- ${error}`);
  process.exit(1);
}

console.log(JSON.stringify({ status: "pass", htmlFiles: htmlFiles.length }, null, 2));
