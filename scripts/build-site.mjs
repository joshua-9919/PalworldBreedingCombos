import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { findShortestChain } from "../src/chain-engine.js";
import { buildParentPairs } from "../src/pair-engine.js";
import { analyticsTags } from "../src/site-settings.js";
import { buildBreedingEvidence } from "./breeding-1-0-evidence.mjs";

const root = resolve(import.meta.dirname, "..");
const out = join(root, "dist");
const fixtureMode = process.argv.includes("--fixture");
const productionMode = process.argv.includes("--production");
// The static production command is authoritative when no environment override is supplied.
// An explicit non-production override must still suppress both loaders and CSP permissions.
const analyticsEnabled = productionMode && (process.env.NEXT_PUBLIC_BUILD_ENV ?? "production") === "production";
const candidateIndex = process.argv.indexOf("--candidate");
const candidateMode = candidateIndex >= 0;
if ([fixtureMode, candidateMode, productionMode].filter(Boolean).length !== 1) throw new Error("Choose exactly one build mode: --fixture, --candidate <dataset>, or --production");
if (candidateMode && !process.argv[candidateIndex + 1]) throw new Error("--candidate requires a dataset path");

const datasetPath = fixtureMode
  ? join(root, "data/fixtures/dataset.fixture.json")
  : candidateMode
    ? resolve(process.argv[candidateIndex + 1])
    : resolve(process.env.DATASET_PATH || join(root, "data/launch/dataset.json"));

const validatorArgs = [join(root, "scripts/validate-data.mjs"), datasetPath];
if (productionMode) validatorArgs.push("--production");
execFileSync(process.execPath, validatorArgs, { stdio: "inherit" });

const dataset = JSON.parse(await readFile(datasetPath, "utf8"));
const prototypeCss = await readFile(join(root, "design/prototype/styles.css"), "utf8");
const appCss = await readFile(join(root, "src/app.css"), "utf8");
const appJs = await readFile(join(root, "src/app.js"), "utf8");
const analyticsJs = await readFile(join(root, "src/analytics.js"), "utf8");
const siteSettingsJs = await readFile(join(root, "src/site-settings.js"), "utf8");
const chainEngineJs = await readFile(join(root, "src/chain-engine.js"), "utf8");
const pairEngineJs = await readFile(join(root, "src/pair-engine.js"), "utf8");
const fingerprint = (value) => createHash("sha256").update(value).digest("hex").slice(0, 12);
const stylesBundle = `${prototypeCss}\n${appCss}`;
const datasetJson = JSON.stringify(dataset);
const chainEngineVersion = fingerprint(chainEngineJs);
const pairEngineVersion = fingerprint(pairEngineJs);
const appBundle = appJs
  .replace('"./chain-engine.js"', `"./chain-engine.js?v=${chainEngineVersion}"`)
  .replace('"./pair-engine.js"', `"./pair-engine.js?v=${pairEngineVersion}"`);
const productionAnalyticsStart = "/* production-analytics-start */";
const productionAnalyticsEnd = "/* production-analytics-end */";
const productionAnalyticsStartAt = analyticsJs.indexOf(productionAnalyticsStart);
const productionAnalyticsEndAt = analyticsJs.indexOf(productionAnalyticsEnd);
if (productionAnalyticsStartAt < 0 || productionAnalyticsEndAt < productionAnalyticsStartAt) throw new Error("production analytics block missing from src/analytics.js");
const analyticsBundle = analyticsEnabled
  ? analyticsJs.replace("const productionBuild = false;", "const productionBuild = true;")
  : `${analyticsJs.slice(0, productionAnalyticsStartAt)}${analyticsJs.slice(productionAnalyticsEndAt + productionAnalyticsEnd.length).replace(/^\n+/, "")}`;
if (analyticsEnabled && !analyticsBundle.includes("const productionBuild = true;")) throw new Error("production analytics gate was not enabled");
if (analyticsEnabled && !analyticsBundle.includes("from \"./site-settings.js\"")) throw new Error("production analytics bundle does not import site settings");
if (!analyticsEnabled && /site-settings\.js|googletagmanager\.com|google-analytics\.com|clarity\.ms|cloudflareinsights\.com|appendAnalyticsScript/.test(analyticsBundle)) throw new Error("disabled analytics bundle still contains a tag loader");
const assetVersions = {
  styles: fingerprint(stylesBundle),
  app: fingerprint(appBundle),
  analytics: fingerprint(analyticsBundle),
  dataset: fingerprint(datasetJson)
};
const origin = "https://palworldbreedingcombos.com";
const noindex = !productionMode;
const productionAttribute = productionMode ? " data-build=\"production\"" : "";
// Keep the production host allowlist shared by the HTML and Pages headers.
// Vendor bootstraps run in the local module, not in inline scripts.
const scriptSources = new Set(["'self'"]);
const connectSources = new Set(["'self'"]);
if (analyticsEnabled && (analyticsTags.ga4 || analyticsTags.gtm)) {
  scriptSources.add("https://www.googletagmanager.com");
  connectSources.add("https://www.googletagmanager.com");
}
if (analyticsEnabled && analyticsTags.ga4) {
  connectSources.add("https://www.google-analytics.com");
  connectSources.add("https://region1.google-analytics.com");
  connectSources.add("https://analytics.google.com");
  connectSources.add("https://region1.analytics.google.com");
}
if (analyticsEnabled && analyticsTags.clarity) {
  scriptSources.add("https://www.clarity.ms");
  scriptSources.add("https://scripts.clarity.ms");
  // Clarity selects a regional collection subdomain at runtime.
  connectSources.add("https://*.clarity.ms");
}
if (analyticsEnabled && analyticsTags.cloudflare) {
  scriptSources.add("https://static.cloudflareinsights.com");
  connectSources.add("https://cloudflareinsights.com");
}
if (analyticsEnabled && analyticsTags.plausible?.src && analyticsTags.plausible.domain) {
  const provider = new URL(analyticsTags.plausible.src, origin);
  if (provider.protocol !== "https:" || !/^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(provider.origin)) {
    throw new Error("Plausible requires an HTTPS script origin");
  }
  if (provider.origin !== origin) {
    scriptSources.add(provider.origin);
    connectSources.add(provider.origin);
  }
}
const productionCspPolicy = `script-src ${[...scriptSources].join(" ")}; connect-src ${[...connectSources].join(" ")}`;
const productionCsp = productionMode
  ? `<meta http-equiv="Content-Security-Policy" content="${productionCspPolicy}">`
  : "";

await rm(out, { recursive: true, force: true });
await mkdir(join(out, "assets"), { recursive: true });
await mkdir(join(out, "brand"), { recursive: true });
await writeFile(join(out, "assets/styles.css"), stylesBundle);
await writeFile(join(out, "assets/app.js"), appBundle);
await writeFile(join(out, "assets/analytics.js"), analyticsBundle);
if (analyticsEnabled) await writeFile(join(out, "assets/site-settings.js"), siteSettingsJs);
await writeFile(join(out, "assets/chain-engine.js"), chainEngineJs);
await writeFile(join(out, "assets/pair-engine.js"), pairEngineJs);
await writeFile(join(out, "assets/dataset.json"), datasetJson);
await cp(join(root, "public/brand"), join(out, "brand"), { recursive: true });
await cp(join(root, "public/product-hunt"), join(out, "product-hunt"), { recursive: true });
await cp(join(root, "public/site.webmanifest"), join(out, "site.webmanifest"));
for (const entry of await readdir(join(root, "public"))) {
  if (entry.endsWith(".txt")) await cp(join(root, "public", entry), join(out, entry));
}

const escapeHtml = (value) => String(value ?? "").replace(/[&<>'"]/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;"
})[char]);
const pinterestDomainVerification = '<meta name="p:domain_verify" content="876c1aee0d58498f8f084d242da8b83d">';

const parentsUrl = (first, second) => `/?mode=parents&amp;parentA=${encodeURIComponent(first.slug)}&amp;parentB=${encodeURIComponent(second.slug)}#calculator`;
const targetLookupUrl = (pal) => `/combos/?mode=target&amp;target=${encodeURIComponent(pal.slug)}#combo-lookup`;
const homeTargetUrl = (pal) => `/?mode=target&amp;target=${encodeURIComponent(pal.slug)}#calculator`;
const chainExampleUrl = "/chain/?example=two-step#chain-planner";

// Resolve both versions of the same Felbat example with the public planner's engine.
function buildWorkedExample({ pals, combinations }) {
  const byId = new Map(pals.map((pal) => [pal.id, pal]));
  const starters = ["Dinossom Lux", "Wumpo Botan"].map((name) => pals.find((pal) => pal.name === name));
  const target = pals.find((pal) => pal.name === "Felbat");
  if (!combinations || !target?.breedable || starters.some((pal) => !pal?.breedable)) return null;
  const ownedIds = starters.map((pal) => pal.id);
  const [a, b] = [...ownedIds].sort();
  const unrestricted = (row) => row.parentAGender === "WILDCARD" && row.parentBGender === "WILDCARD";
  const plan = (ids) => findShortestChain({
    ownedIds: ids, targetId: target.id, constraints: { excludeLegendary: false, excludeUnavailable: false }, pals, combinations
  });
  const route = plan(ownedIds);
  if (!route.ok || route.steps.length !== 2) return null;
  const [first, last] = route.steps;
  const middle = byId.get(first.childId);
  if (first.parentAId !== a || first.parentBId !== b || middle?.name !== "Nyafia"
    || !middle.breedable || ownedIds.includes(middle.id) || last.childId !== target.id) return null;

  // Adding only the first hatchling must remove exactly the first pairing.
  const shorter = plan([...ownedIds, middle.id]);
  if (!shorter.ok || shorter.steps.length !== 1) return null;
  const [remaining] = shorter.steps;
  if (remaining.parentAId !== last.parentAId || remaining.parentBId !== last.parentBId
    || remaining.childId !== target.id || !unrestricted(remaining)) return null;
  for (const step of route.steps) {
    const [left, right] = [step.parentAId, step.parentBId].sort();
    const matches = combinations.filter((row) => row.parentAId === left && row.parentBId === right);
    const pairs = buildParentPairs({ targetId: step.childId, pals, combinations });
    if (matches.length !== 1 || matches[0].childId !== step.childId || !unrestricted(matches[0])
      || (productionMode && step === last && matches[0].verificationStatus !== "verified")
      || !pairs.some((row) => row.parentAId === left && row.parentBId === right && unrestricted(row))) return null;
  }
  const name = (id) => escapeHtml(byId.get(id).name);
  const partnerId = last.parentAId === first.childId ? last.parentBId : last.parentAId;
  if (![last.parentAId, last.parentBId].includes(first.childId) || !ownedIds.includes(partnerId)) return null;
  return {
    parentA: name(ownedIds[0]), parentB: name(ownedIds[1]), child: name(first.childId),
    partner: name(partnerId),
    target: name(last.childId),
    pairUrl: parentsUrl(...starters),
    targetUrl: targetLookupUrl(byId.get(first.childId)),
    finalPairUrl: parentsUrl(byId.get(first.childId), byId.get(partnerId)),
    finalTargetUrl: targetLookupUrl(byId.get(last.childId))
  };
}
const example = fixtureMode ? null : buildWorkedExample(dataset);
if (productionMode && example?.partner !== "Dinossom Lux") throw new Error("The homepage requires a verified Nyafia + Dinossom Lux → Felbat record matching the reverse lookup and both Felbat chain plans");
const pairExample = example ? `${example.parentA} + ${example.parentB} produces ${example.child}` : "Choose two breedable Pals to see their offspring";

const palDatalist = `<datalist id="pal-options">${dataset.pals.map((pal) => `<option value="${escapeHtml(pal.paldexNo)} · ${escapeHtml(pal.name)}"></option>`).join("")}</datalist>`;
const palInput = ({ id, name = "", attrs = "", placeholder = "Search by name or Paldeck number" }) => `<input class="select-native pal-search" type="text" id="${id}" ${name ? `name="${name}"` : ""} list="pal-options" autocomplete="off" placeholder="${placeholder}" ${attrs} required>`;
const fixtureBanner = fixtureMode
  ? `<div class="fixture-banner">Development fixture — synthetic records only. This build is noindex and must not be deployed as production.</div>`
  : candidateMode
    ? `<div class="fixture-banner">Candidate preview — partially verified review data. This build is noindex and must not be deployed as production.</div>`
    : "";

function header(active = "") {
  return `${fixtureBanner}<header class="site-header"><a class="brand" href="/" aria-label="Palworld Breeding Combos home"><span class="brand-mark" aria-hidden="true"><i></i><b></b><em></em></span><span>Palworld <strong>Breeding Combos</strong></span></a><nav aria-label="Primary navigation"><a class="${active === "calculator" ? "is-active" : ""}" href="/">Calculator</a><a class="${active === "combos" ? "is-active" : ""}" href="/combos/">All Combos</a><a class="${active === "chain" ? "is-active" : ""}" href="/chain/">Chain Planner</a><a class="${active === "how-to" ? "is-active" : ""}" href="/how-to-use/">How to Use</a></nav></header>`;
}

function footer() {
  return `<footer><div class="shell footer-grid"><p><strong>Palworld Breeding Combos</strong><br>Independent, unofficial fan-made tool.</p><nav aria-label="Footer"><a href="/how-to-use/">How to Use</a><a href="/guide/">Breeding Guide</a><a href="/guide/breeding-basics/">Breeding Basics</a><a href="/data-sources/">Data Sources</a><a href="/about/">About</a><a href="/contact/">Contact</a><a href="/privacy/">Privacy</a><a href="/terms/">Terms</a><a href="/disclaimer/">Disclaimer</a></nav></div></footer>`;
}

function datasetStrip() {
  const m = dataset.manifest;
  return `<div class="dataset-strip"><div class="shell"><span>Palworld ${escapeHtml(m.gameVersion)}</span><span>${dataset.pals.length} Pals</span><span>${(dataset.combinations ?? dataset.specialCombinations).length.toLocaleString("en-US")} combinations</span><a href="/data-sources/">${escapeHtml(m.verificationStatus)} data · updated ${escapeHtml(new Date(m.generatedAt).toISOString().slice(0, 10))}</a></div></div>`;
}

function document({ path, title, description, ogTitle = title, ogDescription = description, active, body, schema, indexable = true, canonicalize = true, includeSchema = true, interactive = false }) {
  const canonical = `${origin}${path}`;
  const pageNoindex = noindex || !indexable;
  body = body.replace("<strong>Clear selection</strong>", "<strong>Clear my Palbox</strong>");
  const routeSchema = schema || { "@context":"https://schema.org", "@type":"WebPage", "name":title, "url":canonical };
  const canonicalMetadata = canonicalize ? `<meta property="og:url" content="${canonical}"><link rel="canonical" href="${canonical}">` : "";
  const schemaMarkup = includeSchema ? `<script type="application/ld+json">${JSON.stringify(routeSchema).replace(/</g, "\\u003c")}</script>` : "";
  const datasetAttribute = interactive ? ` data-dataset-url="/assets/dataset.json?v=${assetVersions.dataset}"` : "";
  const appScript = interactive ? `<script type="module" src="/assets/app.js?v=${assetVersions.app}"></script>` : "";
  return `<!doctype html><html lang="en"${productionAttribute}${datasetAttribute}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#07110f">${pinterestDomainVerification}${productionCsp}<title>${escapeHtml(title)}</title><meta name="description" content="${escapeHtml(description)}"><meta name="robots" content="${pageNoindex ? "noindex,nofollow" : "index,follow"}"><meta property="og:type" content="website"><meta property="og:title" content="${escapeHtml(ogTitle)}"><meta property="og:description" content="${escapeHtml(ogDescription)}">${canonicalMetadata}<meta property="og:image" content="${origin}/brand/og-default.png"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta property="og:image:alt" content="Abstract breeding lineage diagram connecting parent nodes to an egg-shaped result"><meta name="twitter:card" content="summary_large_image"><meta name="twitter:image" content="${origin}/brand/og-default.png"><link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="apple-touch-icon" href="/brand/apple-touch-icon.png"><link rel="manifest" href="/site.webmanifest"><link rel="stylesheet" href="/assets/styles.css?v=${assetVersions.styles}">${schemaMarkup}<script type="module" src="/assets/analytics.js?v=${assetVersions.analytics}"></script></head><body>${header(active)}<main>${body}</main>${datasetStrip()}${footer()}${appScript}</body></html>`;
}

const emptyResult = (attribute = "data-result") => `<output class="result-panel" ${attribute} aria-live="polite"><div class="empty-egg" aria-hidden="true"><span></span></div><p class="result-label">Expected offspring</p><h3>Choose a Pal to get started</h3><p>Results will show their game version, dataset version, and verification status.</p></output>`;

const parentsForm = `<form class="calculator-grid" data-parents-form><div class="inputs-panel home-fields"><div class="tool-field"><label for="parentA">Parent 1</label>${palInput({ id:"parentA", name:"parentA" })}</div><div class="tool-field"><label for="parentB">Parent 2</label>${palInput({ id:"parentB", name:"parentB" })}</div><button class="button primary full" type="submit">Calculate offspring</button></div>${emptyResult()}</form>`;

// Mount only the requested home mode, reusing the same target lookup as All Combos.
const homeTargetTemplate = `<template id="home-target-template"><div class="calculator-grid" data-home-target><div class="inputs-panel home-fields"><div class="tool-field"><label for="targetPal">Target Pal</label>${palInput({ id:"targetPal", attrs:"data-target-select" })}</div><button class="button primary full" type="button" data-run-target>Find parent combinations</button></div><output class="result-panel" data-target-result aria-live="polite"><p class="result-label">Direct parent combinations</p><h3>Choose a target Pal</h3><p>Enter the Pal you want to hatch to compare its parent pairs.</p></output></div></template>`;

const homeWorkbench = `<section class="tool-heading shell"><h1>Palworld Breeding Calculator 1.0</h1><p class="lede">Search by English name or Paldeck number.</p></section>
  <section class="workbench shell tool-workbench" id="calculator" aria-label="Breeding calculator">
    <div class="mode-tabs"><a class="active" data-home-parents-tab aria-current="page" href="/#calculator">Parents → Child</a><a data-home-target-tab href="/?mode=target#calculator">Target → Parents</a><a href="/combos/?mode=one-parent">One Parent</a><a href="/chain/">Owned Pals → Chain</a></div>
    ${parentsForm}${homeTargetTemplate}${palDatalist}
  </section>`;

const anubisPath = "/breeding/anubis/";
const anubisHeading = "How to Breed Anubis in Palworld 1.0";

// Reserve the first eligible reverse result for the existing homepage example.
// The separate editorial guide must have three other verified, unambiguous pairs.
function selectAnubisPairs({ manifest, pals, combinations }) {
  const target = pals.find((pal) => pal.name === "Anubis" && pal.slug === "anubis");
  if (!target?.breedable || !combinations || manifest.environment !== "launch"
    || manifest.verificationStatus !== "verified" || !/^1\.0\b/.test(manifest.gameVersion)
    || manifest.datasetVersion !== "palcalc-v28-v1.22.0-owner-approved-20261004") {
    throw new Error("The Anubis guide requires the approved Palworld 1.0 launch dataset and a breedable Anubis");
  }
  const reverse = buildParentPairs({ targetId: target.id, pals, combinations });
  const seen = new Set();
  const eligible = reverse.filter(({ parentA, parentB, parentAGender, parentBGender }) => {
    if (parentAGender !== "WILDCARD" || parentBGender !== "WILDCARD"
      || !parentA?.breedable || !parentB?.breedable || parentA.id === parentB.id
      || parentA.id === target.id || parentB.id === target.id
      || parentA.availability === "unavailable" || parentB.availability === "unavailable") return false;
    const [a, b] = [parentA.id, parentB.id].sort();
    const key = `${a}:${b}`;
    if (seen.has(key)) return false;
    // Match findChild's canonical ID order, including its ambiguous-result boundary.
    const matches = combinations.filter((row) => row.parentAId === a && row.parentBId === b);
    if (matches.length !== 1 || matches[0].childId !== target.id || matches[0].verificationStatus !== "verified"
      || matches[0].parentAGender !== "WILDCARD" || matches[0].parentBGender !== "WILDCARD") return false;
    seen.add(key);
    return true;
  });
  const [home, ...alternatives] = eligible;
  if (!home || alternatives.length < 3) throw new Error("Anubis requires a homepage pair and three distinct verified alternatives");
  // Include a named variant when available, without inferring its pairing from the base form.
  const variantIndex = alternatives.findIndex(({ parentA, parentB }) =>
    [parentA, parentB].some((pal) => pal.paldexNo.endsWith("B")));
  if (variantIndex >= 3) alternatives[2] = alternatives[variantIndex];
  const recipes = alternatives.slice(0, 3).map(({ parentA, parentB }) =>
    [parentA, parentB].sort((a, b) => a.name.localeCompare(b.name, "en")))
    .sort(([a], [b]) => a.name.localeCompare(b.name, "en"));
  return { target, home, recipes };
}
const anubis = productionMode ? selectAnubisPairs(dataset) : null;

function homeAnubisSection() {
  if (!anubis) return "";
  const { target, home: { parentA, parentB } } = anubis;
  const parents = `${escapeHtml(parentA.name)} + ${escapeHtml(parentB.name)}`;
  return `<section class="content-page" aria-labelledby="first-anubis-title"><div class="shell prose">
    <h2 id="first-anubis-title">Can you breed your first Anubis without owning one?</h2>
    <p>Yes. You can hatch your first Anubis with this pair: <strong>${parents} → Anubis</strong>. Put one male and one female of these two species in the Breeding Farm, supply Cake and incubate their egg. Either species can be the male for this pairing.</p>
    <h2>Skip pairs that already need Anubis</h2>
    <p>In the Palworld 1.0 breeding calculator, choose <strong>Target → Parents</strong>, enter <strong>Anubis</strong> as the Target Pal and select <strong>Find parent combinations</strong>. Each row under <strong>Direct parent combinations</strong> shows two parents, not a parent and its child.</p>
    <p>Check both sides of the plus sign. Anubis + Anubis can give you another Anubis, but it can’t give you your first. Skip any row with Anubis on either side. Look for <strong>${parents}</strong> or another pair you already have in your Palbox. Select <strong>Show all</strong> if you need more options. <a href="/how-to-use/#pair-not-visible">what if the pair isn’t visible?</a></p>
    <h2>Check the parents in the calculator</h2>
    <p>Switch to <strong>Parents → Child</strong> and enter the two names from the same row. Match the exact variants, then select <strong>Calculate offspring</strong>. For the example above, you should see <strong>Anubis</strong> under <strong>Expected offspring</strong>.</p>
    <nav aria-label="Anubis calculator shortcuts"><ol class="breeding-steps">
      <li><a href="${homeTargetUrl(target)}">Find parent pairs for Anubis</a></li>
      <li><a href="${parentsUrl(parentA, parentB)}">Check the offspring of ${parents}</a></li>
    </ol></nav>
    <p>Both links fill in the calculator for you. Change the target to look up another Pal, or replace either parent and calculate again to see what would hatch.</p>
    <p>Missing one of these parents? <a href="${anubisPath}">Compare three other Anubis breeding pairs</a> by the Pals and variants you already own.</p>
  </div></section>`;
}

const homeBody = () => `${homeWorkbench}${homeAnubisSection()}<section class="hero shell"><div class="hero-copy"><p class="eyebrow"><span></span> Built for Palworld 1.0 data</p><h2>Start with what you know</h2><p class="lede">Choose two parents to see their offspring in Palworld 1.0. You can also find parents for a target, explore partners for one Pal, or plan a chain from your Palbox.</p><p>A parent is one Pal placed in the Breeding Farm. Choose the other Pal you want to breed with Parent 1. Game version, dataset version, and generated date appear with every result.</p><div class="hero-actions"><a class="button primary" href="/#calculator">Choose two parents</a><a class="button secondary" href="/combos/">Find parents for a target</a></div></div><aside class="version-card"><div class="version-top"><span>Field data</span><span class="status"><i></i>${escapeHtml(dataset.manifest.verificationStatus)}</span></div><dl><div><dt>Game version</dt><dd>${escapeHtml(dataset.manifest.gameVersion)}</dd></div><div><dt>Dataset</dt><dd>${escapeHtml(dataset.manifest.datasetVersion)}</dd></div><div><dt>Generated</dt><dd>${escapeHtml(new Date(dataset.manifest.generatedAt).toISOString().slice(0, 10))}</dd></div><div><dt>Source</dt><dd>${escapeHtml(dataset.manifest.sourceRevision)}</dd></div></dl><p>Production results are gated by version and source validation.</p></aside></section>${homeExampleSection}${beginnerGuideSection}${popularTargetsSection}<section class="paper-section"><div class="shell"><p class="section-kicker dark">The field method</p><div class="section-title-row"><h2>Find the Palworld breeding combo you need</h2><p>Start with what you know instead of scanning a spreadsheet.</p></div><div class="method-grid"><article><span>01</span><h3>Parents to offspring</h3><p>Select two Pals and see the resulting species, including special-combination handling.</p></article><article><span>02</span><h3>Target to parents</h3><p>Choose the Pal you want and compare validated parent pairs.</p></article><article><span>03</span><h3>Chains from your Palbox</h3><p>Limit routes to owned Pals and exclude parents that do not fit your save.</p></article></div></div></section><section class="trust-section shell"><div class="trust-copy"><p class="section-kicker">Evidence before eggs</p><h2>Why the data version matters</h2><p>A breeding result is only useful when it matches the game data you are playing. This site publishes the supported game version, dataset revision, generated date, and verification status.</p><a class="text-link" href="/data-sources/">View data sources and changes →</a><p>This independent, unofficial fan tool runs its own lookups on a versioned dataset normalized from PalCalc’s roster and breeding tables. It is not the PalCalc app and is not affiliated with Pocketpair. <a class="text-link" href="/palcalc/">Compare PalCalc with this browser calculator →</a></p></div><div class="data-ledger"><div><span>Game version</span><b>${escapeHtml(dataset.manifest.gameVersion)}</b></div><div><span>Generated</span><b>${escapeHtml(new Date(dataset.manifest.generatedAt).toISOString().slice(0, 10))}</b></div><div><span>Source revision</span><b>${escapeHtml(dataset.manifest.sourceRevision)}</b></div><div><span>Verification</span><b>${escapeHtml(dataset.manifest.verificationStatus)}</b></div><div><span>Known gaps</span><b>${dataset.knownGaps.length}</b></div></div></section><section class="faq paper-section"><div class="shell narrow"><p class="section-kicker dark">Quick answers</p><h2>Palworld breeding calculator FAQ</h2>${faqDetails(homeFaq)}</div></section>`;

const homeExampleSection = `<section class="content-page" aria-labelledby="lookup-example-title"><div class="shell prose">
  <h2 id="lookup-example-title">Check an egg in both directions</h2>
  <h3>PalCalc or a browser lookup?</h3>
  <p>PalCalc is the upstream project behind our breeding data. Its desktop app can read compatible Palworld saves. This site is an independent browser lookup where you choose two parents without uploading a save. <a href="/palcalc/">Compare PalCalc with this browser calculator</a>.</p>
  ${productionMode && example ? `<p>The <a href="https://github.com/tylercamp/palcalc/blob/v1.22.0/PalCalc.Model/breeding.json">PalCalc v1.22.0 breeding table</a> for Palworld ${escapeHtml(dataset.manifest.gameVersion)} lists <strong>${example.child} + ${example.partner} → ${example.target}</strong>.</p>
  <p><a href="${example.finalPairUrl}">Open the calculator with ${example.child} and ${example.partner} selected as parents</a>. Look for <strong>${example.target}</strong> under <strong>Expected offspring</strong>. You can change either parent and select <strong>Calculate offspring</strong> to check another pair.</p>
  <p>To check the same egg in reverse, <a href="${example.finalTargetUrl}">look up parents for ${example.target}</a>. If the pair isn’t visible, expand the parent list and look for the same two names in either order.</p>` : `<p>Calculate an egg from two known parents, then look up the resulting species under Target → Parents. This preview does not publish a validated game example.</p>`}
  <p>Not sure which search to use? The <a href="/how-to-use/">calculator walkthrough</a> shows when to start with parents, a target or your Palbox.</p>
  </div></section>`;

const popularTargetNames = ["Anubis", "Jetragon", "Orserk", "Shadowbeak", "Frostallion", "Lyleen", "Faleris", "Yakumo"];
const popularTargetLinks = popularTargetNames.map((name) => dataset.pals.find((pal) => pal.name === name)).filter(Boolean)
  .map((pal) => `<a href="/combos/?target=${escapeHtml(pal.slug)}"><span>#${escapeHtml(pal.paldexNo)}</span><strong>${escapeHtml(pal.name)}</strong><small>Find parent pairs →</small></a>`).join("");
const beginnerGuideSection = `<section class="getting-started shell" aria-labelledby="getting-started-title"><div class="game-intro"><p class="section-kicker">Palworld in plain English</p><p><strong>Palworld is an open-world survival game built around creatures called Pals.</strong> Two Pals can produce an egg at a Breeding Farm, but the child depends on the parent combination. This site helps you check that result or plan the parents you need.</p><a href="/guide/breeding-basics/">Read the beginner breeding guide →</a></div><dl class="term-strip"><div><dt>Pal</dt><dd>A creature you catch</dd></div><div><dt>Parent</dt><dd>A Pal used for breeding</dd></div><div><dt>Target</dt><dd>The Pal you want</dd></div><div><dt>Palbox</dt><dd>Pals you already own</dd></div><div><dt>Cake</dt><dd>Breeding item in the game</dd></div><div><dt>Chain</dt><dd>Several breeding steps</dd></div></dl><div class="getting-started-head"><div><p class="section-kicker">New to breeding?</p><h2 id="getting-started-title">What this calculator helps you do</h2></div><p>Choose the situation that matches your game. You do not need to understand breeding values or formulas first.</p></div><div class="goal-grid"><a href="/#calculator"><span>01 · I have two parents</span><h3>See which Pal they produce</h3><p>Search for Parent 1 and Parent 2, then calculate the expected offspring.</p><strong>Choose two parents →</strong></a><a href="/combos/"><span>02 · I want a specific Pal</span><h3>Find parents that can breed it</h3><p>Choose your target Pal and compare all available direct parent combinations.</p><strong>Find parents for a target →</strong></a><a href="/chain/"><span>03 · I want a reachable route</span><h3>Start from Pals in my Palbox</h3><p>Select Pals you already own and build a short route while excluding unsuitable parents.</p><strong>Build from Pals I own →</strong></a></div><ol class="quick-steps"><li><b>Pick your goal</b><span>Use one of the three starting points above.</span></li><li><b>Search for Pals</b><span>Type an English name or Paldeck number.</span></li><li><b>Check the result</b><span>Review the breeding steps and Palworld 1.0 data version before using Cake.</span></li></ol></section>`;
const popularTargetsSection = `<section class="popular-targets shell" aria-labelledby="popular-targets-title"><div><p class="section-kicker">Popular targets</p><h2 id="popular-targets-title">Start with a Pal you want</h2><p>Jump straight to current parent combinations, or use your Palbox to build a shorter practical route.</p></div><div class="popular-target-grid">${popularTargetLinks}</div><a class="text-link" href="/chain/">Plan from Pals you already own →</a></section>`;

// Use the same one-parent records as the browser and confirm the pair in the reverse lookup.
function buildNyafiaExample({ pals, combinations }) {
  const parent = pals.find((pal) => pal.name === "Dinossom Lux");
  const target = pals.find((pal) => pal.name === "Nyafia");
  if (!parent?.breedable || !target || !combinations) return null;
  const oneParent = combinations.filter((row) => row.parentAId === parent.id || row.parentBId === parent.id);
  const reverse = buildParentPairs({ targetId: target.id, pals, combinations });
  const unrestricted = (row) => row.parentAGender === "WILDCARD" && row.parentBGender === "WILDCARD";
  for (const row of oneParent) {
    if (row.childId !== target.id || !unrestricted(row)) continue;
    const partnerId = row.parentAId === parent.id ? row.parentBId : row.parentAId;
    const partner = pals.find((pal) => pal.id === partnerId);
    if (!partner?.breedable || partner.id === target.id || partner.id === parent.id) continue;
    const listed = reverse.some((pair) => unrestricted(pair)
      && ((pair.parentAId === parent.id && pair.parentBId === partner.id)
        || (pair.parentBId === parent.id && pair.parentAId === partner.id)));
    if (!listed) continue;
    // A first egg must not require the missing partner or Nyafia itself.
    const sourcePair = buildParentPairs({ targetId: partner.id, pals, combinations }).find((pair) =>
      unrestricted(pair) && [pair.parentA, pair.parentB].every((pal) =>
        pal?.breedable && pal.id !== partner.id && pal.id !== target.id));
    return {
      partner: escapeHtml(partner.name),
      parentUrl: `/combos/?mode=one-parent&amp;parent=${encodeURIComponent(parent.slug)}#combo-lookup`,
      targetUrl: `/combos/?mode=target&amp;target=${encodeURIComponent(target.slug)}#combo-lookup`,
      partnerTargetUrl: targetLookupUrl(partner),
      sourcePair: sourcePair ? `${escapeHtml(sourcePair.parentA.name)} + ${escapeHtml(sourcePair.parentB.name)}` : null
    };
  }
  return null;
}
const nyafia = fixtureMode ? null : buildNyafiaExample(dataset);
if (productionMode && !nyafia) throw new Error("The Dinossom Lux and Nyafia example must agree in the one-parent and target lookups");

const combosBody = `<section class="tool-heading shell"><p class="breadcrumb"><a href="/">Calculator</a> / All Combos</p><h1>Palworld Breeding Combos</h1><p class="lede">Enter a target Pal or one parent you own.</p></section>
  <section class="workbench shell tool-workbench" id="combo-lookup" aria-label="Breeding combo lookup"><div class="calculator-grid"><div class="inputs-panel"><label for="targetPal">Target Pal</label>${palInput({ id:"targetPal", attrs:'aria-describedby="combo-target-help" data-target-select' })}<div class="field-divider" aria-hidden="true"></div><label for="oneParent">Or start with one parent</label>${palInput({ id:"oneParent", attrs:'aria-describedby="combo-parent-help" data-one-parent' })}${palDatalist}</div><div><output class="result-panel" data-target-result aria-live="polite"><p class="result-label">Direct parent combinations</p><h3>Choose a target Pal</h3><p>Select a target to search the active dataset.</p></output><output class="result-panel hidden" data-one-result aria-live="polite"></output></div></div>
  <div class="workbench-head"><div><p class="section-kicker">Reverse lookup</p><h2>Browse breeding combos by Pal</h2><a class="text-link" href="#combo-guide">Follow the Dinossom Lux example →</a></div><p>${fixtureMode ? "Fixture results are synthetic and always labeled." : candidateMode ? "Candidate results are review-only and always labeled." : "Results use the active production dataset shown above."}</p></div></section>
  <section class="content-page"><div class="shell prose"><p>Search Palworld Breeding Combos 1.0 by target to compare validated parent pairs, or start with a Pal you own to see which offspring it can produce.</p><p id="combo-target-help">The target is the Pal you want the egg to produce.</p><p id="combo-parent-help">Use the one-parent field when you know one Pal but need possible breeding partners.</p><section id="combo-guide">
  <h2>Find a partner for a Pal you own</h2>
  <p>To find breeding partners for one Pal, enter its English name or Paldeck number in <a href="#oneParent">Or start with one parent</a>. Choose a suggestion and select <strong>Find partners and offspring</strong>.</p>
  <p>Under <strong>Partner results</strong>, each row shows a possible partner after the plus sign and the offspring after the arrow. The Pal you selected stays at the top of the list.</p>
  <p>The <a href="/how-to-use/">calculator walkthrough</a> explains both searches and how to read the results. If you are new to eggs, parents or Cake, start with <a href="/guide/breeding-basics/">breeding basics</a>.</p>
  </section>
  <section>
  <h2>Can Dinossom Lux breed Nyafia?</h2>
  ${nyafia ? `<div class="short-answer"><strong>Yes — one direct pair</strong><p>Dinossom Lux + ${nyafia.partner} → Nyafia</p></div>
  <p><a href="${nyafia.parentUrl}">Open Dinossom Lux’s partner results</a>, or choose <strong>Dinossom Lux</strong> in the one-parent field and select <strong>Find partners and offspring</strong>. Look for <strong>+ ${nyafia.partner} → Nyafia</strong>. The name before the arrow is the other parent you need.</p>` : `<p>This preview does not contain a verified Dinossom Lux and Nyafia pair. With the full dataset, choose <strong>Dinossom Lux</strong> in the one-parent field, select <strong>Find partners and offspring</strong> and look for Nyafia after the arrow. Read the partner from the same row.</p>`}
  </section>
  <section>
  <h2>Check the same pair from Nyafia’s parent list</h2>
  <p>${nyafia ? `<a href="${nyafia.targetUrl}">Open Nyafia’s parent list</a>, or enter` : `When Nyafia is available in the dataset, enter`} <strong>Nyafia</strong> in <a href="#targetPal">Target Pal</a> and select <strong>Find parent combinations</strong>. This time the target is the offspring, and each row shows both parents.</p>
  <p>If the first results do not include the pair, use the <strong>Show all</strong> button when it appears. ${nyafia ? `Find <strong>Dinossom Lux + ${nyafia.partner}</strong> in the list.` : `Look for Dinossom Lux and the partner from the one-parent result in the same row.`} The same two names count as the same pair in either order. Check any gender notes separately.</p>
  </section>
  <section>
  <h2>Which pair can you use?</h2>
  <p>Compare both names in each target result with your Palbox. Choose a row where you own both parents, including the exact variants, and can meet any listed gender requirements. ${nyafia ? `If you own Dinossom Lux but not ${nyafia.partner}, check Nyafia’s other pairs before looking for a new Pal.` : `If you only own one parent in a row, check the other pairs for that target.`}</p>
  ${anubis ? `<p>Trying to hatch your first Anubis? <a href="${anubisPath}">Match an Anubis recipe to your Palbox</a> and check the exact parent variants before using Cake.</p>` : ""}
  <h3>How parent pairs are ordered</h3>
  <p>The order is a reading aid, not a ranking of which pair is easiest for your save. Check the game and dataset versions shown with the result before spending Cake.</p>
  ${example && (example.child !== "Nyafia" || example.parentB !== nyafia?.partner) ? `<h3>Read one real dataset result</h3><p>${pairExample}. Search for ${example.child} as the target, expand the list if needed, and look for those parents.</p>` : ""}
  </section>
  <section>
  <h2>Can you breed the missing parent?</h2>
  ${nyafia ? `<p>In <a href="${nyafia.parentUrl}">Dinossom Lux’s partner results</a>, look for <strong>+ ${nyafia.partner} → Nyafia</strong>. If you own Dinossom Lux but not ${nyafia.partner}, the next egg you need is ${nyafia.partner}.</p>
  <p><a href="${nyafia.partnerTargetUrl}">Set ${nyafia.partner} as the Target Pal</a> to see which pairs can produce it. ${nyafia.sourcePair ? `One option is <strong>${nyafia.sourcePair} → ${nyafia.partner}</strong>. If you own both parents, hatch ${nyafia.partner} first, then breed it with Dinossom Lux to get Nyafia.` : `Look for a pair you own that does not already require ${nyafia.partner}. If you find one, hatch ${nyafia.partner} first, then pair it with Dinossom Lux to breed Nyafia.`}</p>` : `<p>In the <a href="#oneParent">one-parent lookup</a>, find Nyafia after the arrow and read the partner before it. If you don’t own that partner, enter its name in <a href="#targetPal">Target Pal</a> and select <strong>Find parent combinations</strong>.</p>
  <p>Look for a pair you own that can produce the missing parent without already requiring it. Hatch that offspring first, then use it in the original pair. This preview does not contain a verified Nyafia route.</p>`}
  </section>
  <section>
  <h2>Check another pair or plan a chain.</h2>
  <p>${nyafia ? `<a href="${nyafia.targetUrl}">Compare other parent pairs for Nyafia</a>` : `<a href="#targetPal">Compare other pairs for your target</a>`}, or <a href="/#calculator">check the offspring of two Pals you own</a>. Match the exact variants and any gender requirements before breeding.</p>
  <p>If no direct pair fits your Palbox, open the <a href="/chain/">Chain Planner</a>. Set your original target, add the Pals you own with <strong>Add to my Palbox</strong>, then select <strong>Build my shortest chain</strong>. Follow the steps in order and keep any offspring needed as a later parent. The planner skips gender-specific combinations.</p>
  </section>
  <h2>Combo lookup FAQ</h2><details open><summary>How do I search parent pairs for a target pal?</summary><p>Enter the target pal in the lookup above and read the parent pairs in the result on this page.</p></details><details><summary>Can I start from one parent?</summary><p>Yes. One parent lookup stays on this page, in the field next to the target pal search.</p></details><details><summary>What if the result has no direct pair I can use?</summary><p>Open the chain planner and start from Pals already in your Palbox.</p></details></div></section>`;

const chainBody = () => `<section class="tool-heading shell"><h1>Palworld Breeding Chain Calculator</h1><p class="lede" data-chain-intro>Plan a chain from your Palbox to a target Pal.</p></section><section class="workbench shell tool-workbench" id="chain-planner" aria-label="Chain Planner"><form class="calculator-grid" data-chain-form><div class="inputs-panel"><label for="chainTarget">Target Pal</label>${palInput({ id:"chainTarget", name:"target" })}${palDatalist}<label class="owned-search-label" for="ownedPalSearch">Owned Pals</label><div class="owned-picker"><div class="owned-add-row"><input class="select-native pal-search" type="text" id="ownedPalSearch" list="pal-options" autocomplete="off" placeholder="Search a Pal you already own" data-owned-search><button class="button secondary" type="button" data-add-owned>Add to my Palbox</button></div><p class="owned-feedback" data-owned-feedback aria-live="polite">Add at least one starting Pal, then build the route.</p><small class="field-help">Your selection stays in this browser.</small><div class="owned-selection" data-owned-summary aria-live="polite"></div></div><details class="owned-browser"><summary>Browse all ${dataset.pals.filter((pal) => pal.breedable).length} Pals</summary><div class="owned-list">${dataset.pals.filter((pal) => pal.breedable).map((pal) => `<label><input type="checkbox" name="owned" value="${escapeHtml(pal.id)}"> ${escapeHtml(pal.name)}</label>`).join("")}</div></details><fieldset class="constraint-list"><legend>Route constraints</legend><label><input type="checkbox" name="excludeLegendary"> Exclude legendary Pals</label><label><input type="checkbox" name="excludeUnavailable"> Exclude unavailable or unbreedable Pals</label></fieldset><button class="button primary full" type="submit">Build my shortest chain</button><button class="button secondary full" type="button" data-clear-owned>Clear my Palbox</button></div><output class="result-panel" data-chain-result aria-live="polite"><p class="result-label">Shortest available chain</p><h3>Add owned Pals and a target</h3><p>The planner searches versioned combinations in the active dataset.</p></output></form><div class="workbench-head"><div><p class="section-kicker">Local Palbox</p><h2>Start with your Palbox</h2></div><p>Your owned-Pals list is stored locally in this browser.</p></div></section><section class="content-page"><div class="shell prose"><h2>Find a breeding route from your Palbox</h2>
  <p>Choose a target Pal and add the species you already own. The chain calculator searches for a route from your Palbox and shows which offspring you need to hatch before breeding the next pair.</p>
  <p>Use a chain when you cannot make your target with a single pair you own. If you just want to check one egg, use the <a href="/#calculator">two-parent breeding calculator</a>.</p>
  <ol class="breeding-steps"><li>Enter your <strong>Target Pal</strong> by English name or Paldeck number.</li><li>Search for each starting Pal and select <strong>Add to my Palbox</strong>, or check the Pals you own in the browse list.</li><li>Choose any exclusions and select <strong>Build my shortest chain</strong>.</li><li>Read the rows in order. Each row gives two parents and their offspring. Keep the offspring you need for later rows.</li></ol>
  <p>The ${example ? "calculator walkthrough" : '<a href="/how-to-use/">calculator walkthrough</a>'} explains how to switch between a direct pair, a target search and a chain.</p>
  <section>
  <h2>How to breed Felbat in two steps</h2>
  ${example ? `<p>Start with just <strong>${example.parentA}</strong> and <strong>${example.parentB}</strong>. In this Palworld breeding chain, the first egg gives you the missing parent for the second. You’ll use ${example.partner} in both pairings.</p>
  <ol class="breeding-steps">
    <li><strong>${example.parentA} + ${example.parentB} → ${example.child}</strong>. Hatch the first egg and keep ${example.child} as a parent for step 2.</li>
    <li><strong>${example.child} + ${example.partner} → ${example.target}</strong>. Pair the newly hatched ${example.child} with your original ${example.partner}. The second egg gives you ${example.target}.</li>
  </ol>
  <p>New to breeding? See how to hatch ${example.child} from the first egg and use it as a parent in step 2.</p>` : `<p class="notice">This preview does not contain a validated Felbat route with and without Nyafia. No example pairings are shown.</p><p>For an introduction to the Breeding Farm, eggs and Cake, read breeding basics.</p>`}
  <p>If you know which Pals you already own and want to start with, select them manually in the browser planner; if you’d rather plan from the Pals in a compatible Palworld save, see <a href="/palcalc/">how desktop PalCalc compares with the browser planner</a>.</p>
  <p>Find out <a href="/guide/breeding-basics/">what to check if your newly hatched pal can’t breed with the next parent</a>.</p>
  </section>
  <section>
  <h2>Try the route without Nyafia</h2>
  ${example ? `<div class="short-answer"><strong>Try the route without editing your Palbox</strong><p><a href="${chainExampleUrl}">Run the two-step ${example.target} example</a>. It uses only ${example.parentA} and ${example.parentB}, with both exclusions off. The example neither reads nor changes your saved Palbox.</p></div>
  <p>To reproduce the result yourself, set <strong>Target Pal</strong> to <strong>${example.target}</strong> in the <a href="#chain-planner">Palworld breeding chain calculator</a>. Under <strong>Owned Pals</strong>, select only <strong>${example.parentA}</strong> and <strong>${example.parentB}</strong>. Leave both exclusions off and select <strong>Build my shortest chain</strong>.</p>
  <p>The result has <strong>2 breeding steps</strong>. Look for ${example.child} after the first arrow and as a parent in the second row. If you can’t make that first pair in your save, <a href="${example.targetUrl}">compare other pairs for ${example.child}</a> or set it as a temporary target in your own planner.</p>` : `<p>The temporary example needs the full breeding records. You can still use the <a href="#chain-planner">Palworld breeding chain calculator</a> with the Pals available in this preview.</p>`}
  </section>
  <section>
  <h2>What changes if you already have Nyafia?</h2>
  ${example ? `<p>If you opened the temporary example, choose <strong>Return to my Palbox</strong> to use your own selection. Keep <strong>${example.target}</strong> as the target and both exclusions off. Add <strong>${example.child}</strong> to the same starting collection with <strong>Add to my Palbox</strong>.</p>
  <p>With only <strong>${example.parentA}, ${example.parentB} and ${example.child}</strong> selected, choose <strong>Build my shortest chain</strong> again. The result drops to <strong>1 breeding step</strong>.</p>
  <p>Skip <strong>${example.parentA} + ${example.parentB} → ${example.child}</strong> because you already have that offspring. The only remaining pairing is <strong>${example.child} + ${example.partner} → ${example.target}</strong>. See how to <a href="/how-to-use/">check felbat’s parents in the full list</a>.</p>` : `<p>The shorter route is unavailable in this preview. Both calculations must agree on the final pairing before it can be shown here.</p>`}
  </section>
  <h2>What the route does and does not cover</h2>
  <p>The planner searches by generation. It stops when the target first becomes reachable, keeping a path with fewer distinct steps when it finds alternatives for the same child in that generation. This does not guarantee the fewest eggs, least Cake or fastest route in your save.</p>
  <p>The search uses species, not individual Pals, and skips combinations with a specific parent-gender requirement. Check the <a href="/combos/">direct parent pairs</a> for gender notes. The planner does not model traits, available copies or the genders in your Palbox.</p>
  <p>Compare the result’s game version and dataset revision with <a href="/data-sources/">Data Sources</a> before using Cake. <a href="#chain-planner">Return to the chain planner</a> to try another starting set.</p>
  </div></section><section class="faq paper-section"><div class="shell narrow"><p class="section-kicker dark">Chain planner FAQ</p><h2>How does the chain search work?</h2>${faqDetails(chainFaq)}</div></section>`;

const prosePage = (heading, lead, sections, leadHtml = escapeHtml(lead)) => `<section class="page-hero shell"><p class="breadcrumb"><a href="/">Calculator</a> / ${escapeHtml(heading)}</p><h1>${escapeHtml(heading)}</h1><p class="lede">${leadHtml}</p></section><section class="content-page"><article class="shell prose">${sections}</article></section>`;

function anubisBody({ target, recipes }) {
  const m = dataset.manifest;
  const [first, partner] = recipes[0];
  const variant = recipes.flat().find((pal) => pal.paldexNo.endsWith("B"));
  const base = variant && dataset.pals.find((pal) => pal.paldexNo === variant.paldexNo.slice(0, -1));
  const rows = recipes.map(([a, b]) => {
    const names = `${escapeHtml(a.name)} + ${escapeHtml(b.name)}`;
    return `<li class="anubis-recipe">
      <div><h3>${names} → Anubis</h3>
      <p>Paldeck #${escapeHtml(a.paldexNo)} + #${escapeHtml(b.paldexNo)} · One male, one female</p></div>
      <a class="button primary anubis-check" data-anubis-forward href="${parentsUrl(a, b)}" aria-label="Check this pair: ${names}">Check this pair →</a>
    </li>`;
  }).join("");
  return prosePage(anubisHeading,
    `If you have ${first.name}, pair it with ${partner.name} to hatch Anubis. No Anubis parent is needed. Check the other two recipes if your Palbox has a different starting pair.`,
    `<div class="anubis-guide">
    <h2>Which parent do you already have?</h2>
    <p>Find a Pal you own on either side of the plus sign. The other name on that line is the partner you need. Each pair below produces <strong>Anubis (Paldeck #${escapeHtml(target.paldexNo)})</strong> in the 1.0 breeding table.</p>
    <ol class="anubis-recipes">${rows}</ol>
    <p class="anubis-variant"><strong>Match the exact variant.</strong> Read the two Paldeck numbers in the same order as the names. ${variant ? `Choose <strong>${escapeHtml(variant.name)} (#${escapeHtml(variant.paldexNo)})</strong> where it appears${base ? `, not ${escapeHtml(base.name)} (#${escapeHtml(base.paldexNo)})` : ""}.` : "Use the full names shown above, without adding a variant suffix."} A different form is a separate calculator selection. Check the new pair rather than assuming it also produces Anubis.</p>
    <h2>Can either parent be male?</h2>
    <p>Yes, for these three recipes. Each needs <strong>one male and one female</strong>, but neither species has a fixed gender assignment. For example, a male ${escapeHtml(first.name)} can pair with a female ${escapeHtml(partner.name)}, or the genders can be reversed. If both are the same sex, replace one individual with an opposite-sex copy of the same form. Swapping the calculator fields won’t help.</p>
    <p>Assign both Pals to the same Breeding Farm, put Cake in its box and incubate the egg. The lookup predicts the offspring species, not passive skills or the hatchling’s sex. See <a href="/guide/breeding-basics/">breeding basics for your first egg</a> if you’re setting up the farm.</p>
    <h2>Check your recipe in both directions</h2>
    <p>Choose <strong>Check this pair</strong> above to open the <a href="/#calculator">Palworld 1.0 breeding calculator</a> with both parents selected. Look for <strong>Anubis</strong> under <strong>Expected offspring</strong>. Use <strong>Copy share link</strong> to reopen the same selection later.</p>
    <p><a class="button primary anubis-check" data-anubis-reverse href="${homeTargetUrl(target)}">Find parent pairs for Anubis →</a></p>
    <p>The reverse lookup opens <strong>Target → Parents</strong> with Anubis selected. Choose <strong>Show all</strong> if needed and look for both names together, in either order. If none of the three recipes fits your Palbox, compare the other rows that don’t already require Anubis. The <a href="/how-to-use/">calculator walkthrough</a> explains how to check a missing parent.</p>
    <h2>Which version do these recipes use?</h2>
    <p>These pairs come from the same Palworld ${escapeHtml(m.gameVersion)} records as the calculator, normalized from the <a href="https://github.com/tylercamp/palcalc/blob/v1.22.0/PalCalc.Model/breeding.json">PalCalc v1.22.0 breeding table</a>. That tag identifies the data source, not a game patch. A later game version may differ. The table checks do not mean every pairing was tested in-game.</p>
    <ul><li>Dataset: <code>${escapeHtml(m.datasetVersion)}</code></li><li>Generated: ${escapeHtml(new Date(m.generatedAt).toISOString().slice(0, 10))} · Verification: ${escapeHtml(m.verificationStatus)}</li></ul>
    <details><summary>Source revision and checksums</summary><p><code>${escapeHtml(m.sourceRevision)}</code></p></details>
    <p>Review the <a href="/data-sources/">data sources, version history and known gaps</a> before relying on a different patch.</p>
    </div>`);
}

// Publish guide examples only when the direct table and reverse lookup agree.
function buildGuidePairs({ pals, combinations, specialCombinations }) {
  if (!combinations) return null;
  const byId = new Map(pals.map((pal) => [pal.id, pal]));
  const named = (name) => pals.find((pal) => pal.name === name);
  const pairKey = (a, b) => [a, b].sort().join(":");
  const specialKeys = new Set(specialCombinations.map((row) => pairKey(row.parentAId, row.parentBId)));

  function hasReverse(row) {
    const reverse = buildParentPairs({ targetId: row.childId, pals, combinations });
    return reverse.some((pair) => pair.parentAId === row.parentAId && pair.parentBId === row.parentBId
      && pair.parentAGender === row.parentAGender && pair.parentBGender === row.parentBGender);
  }

  function lookup(first, second, expectedChild = null) {
    if (!first?.breedable || !second?.breedable || first.id === second.id) return null;
    const [a, b] = [first.id, second.id].sort();
    if (!expectedChild && specialKeys.has(pairKey(a, b))) return null;
    const matches = combinations.filter((row) => row.parentAId === a && row.parentBId === b);
    if (matches.length !== 1) return null;
    const row = matches[0];
    if (row.parentAGender !== "WILDCARD" || row.parentBGender !== "WILDCARD") return null;
    const child = byId.get(row.childId);
    if (!child || (expectedChild && child.id !== expectedChild.id)) return null;
    if (!hasReverse(row)) return null;
    return {
      first: escapeHtml(first.name), second: escapeHtml(second.name), child: escapeHtml(child.name),
      firstNo: escapeHtml(first.paldexNo), secondNo: escapeHtml(second.paldexNo),
      pairUrl: parentsUrl(first, second), targetUrl: homeTargetUrl(child)
    };
  }

  const ordinary = lookup(named("Lamball"), named("Nitewing"))
    ?? lookup(named("Snock"), named("Dinossom"))
    ?? lookup(named("Dinossom Lux"), named("Wumpo Botan"));
  if (!ordinary) return null;

  // Check the actual gender rows independently of any separate special index.
  // Neither the order of the input fields nor the alphabetical order of names
  // establishes which species must be female for a particular child.
  function lookupGenderPair() {
    const katress = named("Katress");
    const wixen = named("Wixen");
    if (!katress?.breedable || !wixen?.breedable) return null;
    const [a, b] = [katress.id, wixen.id].sort();
    const rows = combinations.filter((row) => row.parentAId === a && row.parentBId === b);
    const femaleFirst = rows.find((row) => row.parentAGender === "FEMALE" && row.parentBGender === "MALE");
    const maleFirst = rows.find((row) => row.parentAGender === "MALE" && row.parentBGender === "FEMALE");
    if (rows.length !== 2 || !femaleFirst || !maleFirst || femaleFirst.childId === maleFirst.childId
      || !rows.every((row) => byId.has(row.childId) && hasReverse(row)
        && (!productionMode || row.verificationStatus === "verified"))) return null;
    const outcomes = [femaleFirst, maleFirst].map((row) => ({
      first: escapeHtml(byId.get(row.parentAId).name), firstGender: row.parentAGender.toLowerCase(),
      second: escapeHtml(byId.get(row.parentBId).name), secondGender: row.parentBGender.toLowerCase(),
      child: escapeHtml(byId.get(row.childId).name)
    }));
    return { outcomes, pairUrl: parentsUrl(katress, wixen) };
  }

  const genderPair = lookupGenderPair();
  for (const row of specialCombinations) {
    const child = byId.get(row.childId);
    if (!child || row.childId === row.parentAId || row.childId === row.parentBId) continue;
    const special = lookup(byId.get(row.parentAId), byId.get(row.parentBId), child);
    if (special) return { ordinary, special, genderPair };
  }
  // PalCalc imports normally store the gender rows in the full table only.
  if (genderPair) return { ordinary, genderPair };
  const child = named("Shadowbeak");
  const special = child && lookup(named("Kitsun"), named("Astegon"), child);
  return special ? { ordinary, special } : null;
}

const guidePairs = fixtureMode ? null : buildGuidePairs(dataset);
if (productionMode && !guidePairs) throw new Error("The breeding guide examples do not match the active pair data");
const guideHeading = "Palworld 1.0 Breeding Calculator Guide";

function guideOpening(genderPair, evidence, ignis, noct) {
  const { sources, approval, recipes: { ordinary }, rankSample } = evidence;
  const rows = genderPair.outcomes.map((row) => {
    const katressFirst = row.first === "Katress";
    return {
      katress: katressFirst ? row.firstGender : row.secondGender,
      wixen: katressFirst ? row.secondGender : row.firstGender,
      child: row.child
    };
  }).sort((a, b) => a.katress.localeCompare(b.katress, "en"));
  const describe = (row) => `${row.katress === "female" ? "Female" : "Male"} Katress with ${row.wixen === "female" ? "female" : "male"} Wixen gives ${row.child}`;
  const label = (value) => value[0].toUpperCase() + value.slice(1);
  const { parentAPower, parentBPower, unit } = ordinary.decoded;
  const { mean } = ordinary.calculation;
  const sourceLink = (source) => `<a href="${escapeHtml(source.url)}">${escapeHtml(source.path)} (${escapeHtml(source.table)} table)</a>`;
  return {
    lead: `No. Swapping the calculator inputs does not change what hatches. ${describe(rows[0])}; ${describe(rows[1]).replace(/^./, (char) => char.toLowerCase())}. <a href="${genderPair.pairUrl}">Open the Palworld 1.0 breeding calculator with Katress and Wixen prefilled</a> to compare both rows or edit either parent.`,
    body: `<section id="guide-opening" aria-label="Katress and Wixen breeding walkthrough">
  <h2>Can swapping the input order change what hatches?</h2>
  <p>Parent 1 and Parent 2 are search fields, not slots reserved for a male or a female. With Wixen in the first box and Katress in the second, the calculator finds the same two records as it does with Katress first. The rows can still be printed in the table’s order. That is not a sign that the calculator ignored your edit: it looks up the same two species and keeps each gender label attached to the species it describes.</p>
  <p>Changing the individuals you use at the Breeding Farm is a different action. To switch from one row below to the other, you need the opposite gender of each species. If you replace only one individual in a male-and-female pair with one of the opposite gender, you end up with two of the same gender, not the other recipe. Check the two individuals before you assign them; moving the names between boxes cannot make an incompatible pair usable.</p>
  <p>That distinction is useful even when a search such as “breeding calculator palworld 1.0” leads you straight to a shared link. The link identifies species, not individuals in a save. It can show which outcomes are recorded for those species, but it cannot tell you which Katress you picked from your Palbox or whether the Wixen you intend to use meets the other condition.</p>

  <h2>Katress + Wixen: match each parent’s gender to the offspring</h2>
  <table>
    <caption>Recorded gender assignments for the two base species</caption>
    <thead><tr><th scope="col">Katress</th><th scope="col">Wixen</th><th scope="col">Expected offspring</th></tr></thead>
    <tbody>${rows.map((row) => `<tr><td>${label(row.katress)}</td><td>${label(row.wixen)}</td><td>${row.child}</td></tr>`).join("")}</tbody>
  </table>
  <p>Read across a single row. Start with the gender of the Katress you intend to use, check the Wixen in the middle column, and read the offspring on the right only if both match. If you are starting with an offspring in mind, read that row in the opposite direction: it tells you what to look for on each parent’s detail screen. The rows are conditions, not two chances from the same egg. If you have not checked a parent’s gender, leave your choice of row open.</p>
  <p><strong>Required inputs:</strong> For the browser lookup, identify two exact parent forms by English name or Paldeck identifier. For a specific prediction about your own pair, you also need the gender of each individual; compare those in-game values with the rows rather than typing them into the calculator. Katress Ignis and Wixen Noct are separate roster entries. They are the recorded children here, not aliases you can use in place of either base parent.</p>
  <p><strong>Decoded values:</strong> The roster maps the names and Paldeck identifiers to internal species identities; the breeding records supply the gender conditions and child identity. Paldeck identifiers and the <code>MALE</code> and <code>FEMALE</code> labels are categorical fields, not quantities. There are no breeding-power units to enter for this lookup, and no average or rounding step selects between these two children.</p>
  <p>The primary inputs to this calculator are the third-party PalCalc ${escapeHtml(approval.release)} files for Palworld ${escapeHtml(evidence.manifest.gameVersion)}, not an official Pocketpair recipe table. In ${sourceLink(sources.roster)}, match the exact form and read its <code>InternalName</code>. In ${sourceLink(sources.pairings)}, match each parent’s internal name with its corresponding <code>Parent1Gender</code> or <code>Parent2Gender</code> on the same record, then decode <code>ChildInternalName</code> through the roster. A name and its gender must travel together even if you read the parents in the opposite order.</p>
  <p>For an independent numerical check, the reviewed <a href="${escapeHtml(rankSample.url)}">Palworld Tools build 24088745 sample</a> corroborates the PalCalc <code>BreedingPower</code> values for the ordinary Lamball and Nitewing example later in this guide: <strong>(${parentAPower} + ${parentBPower}) ÷ 2 = ${mean} ${escapeHtml(unit)}</strong>. Doubling the mean gives ${parentAPower + parentBPower} points, the sum of the two sampled values. That check is about the parent values and arithmetic, not a proof of the offspring or of either Katress and Wixen gender assignment. Those assignments come from the recorded breeding rows; neither a reverse search of the same dataset nor the version label amounts to an independent in-game hatch.</p>

  <h2>Check this pair in the calculator</h2>
  <p>The opening link goes to <strong>Parents → Child</strong> with both base forms selected. Look below the inputs for <strong>Gender-dependent offspring</strong> and match the labels to the Pals you can actually breed. To check order for yourself, put Wixen in Parent 1 and Katress in Parent 2. Select <strong>Calculate offspring</strong> or submit with Enter. Compare each species, gender and child together, not the position of a line on screen.</p>
  <p>A shared URL supplies two roster keys. Decoding the text from it does not prove that either key is valid. If a link is incomplete or the tool cannot recognize a parent, reselect both exact forms from the suggestions and run the lookup again. If you erase a required field, fill it before submitting. If you instead enter an unknown name, check the spelling and variant suffix against the roster. In either case, an earlier result is not an answer for the edited pair. Wait for a fresh result; if the tool still has no validated record, leave the offspring unknown rather than guessing from a nearby name or Paldeck number.</p>
  <p>Already know which child you want? Switch to <strong>Target → Parents</strong> with <a href="${homeTargetUrl(ignis)}">Katress Ignis prefilled</a> or <a href="${homeTargetUrl(noct)}">Wixen Noct prefilled</a>. Confirm the target heading, expand the list with <strong>Show all</strong> if offered, and find both base parents together on one row. Check the gender labels next to the names. If that recipe does not match your Palbox, compare other rows for the same target rather than assuming that reversing the order will make it fit. For a first hatch, skip any pair that already requires the target as a parent.</p>
  <p>Use the game version shown with the result to decide whether this Palworld Breeding Calculator 1.0 example applies to your save. PalCalc ${escapeHtml(approval.release)} names the edition of the source tables, not a game update. If an egg differs from the lookup, note the two exact variants, their genders and your game version before comparing the records. A later patch needs its own evidence; a mismatch by itself does not show which recipe changed.</p>
  </section>`
  };
}

const plannerUrl = (pal) => `/chain/?target=${encodeURIComponent(pal.slug)}#chain-planner`;
const guideBody = () => {
  const { ordinary, special, genderPair } = guidePairs || {};
  const named = (name) => fixtureMode ? undefined : dataset.pals.find((pal) => pal.name === name);
  const ignis = named("Katress Ignis");
  const noct = named("Wixen Noct");
  const katress = named("Katress");
  const wixen = named("Wixen");
  const isRequestedPair = ordinary?.first === "Lamball" && ordinary.second === "Nitewing";
  const confirmsKelpsea = isRequestedPair && ordinary.child === "Kelpsea";
  if (productionMode && !confirmsKelpsea) throw new Error("The guide’s Lamball and Nitewing example must produce Kelpsea in both lookups");
  const confirmsVariants = ["Katress Ignis", "Wixen Noct"].every((name) =>
    genderPair?.outcomes.some((row) => row.child === name));
  if (productionMode && (!confirmsVariants || !ignis || !noct)) throw new Error("The guide requires both verified Katress and Wixen gender assignments and target records");
  const opening = publishChecks ? guideOpening(genderPair, checksEvidence, ignis, noct) : null;
  const outcomeLine = (row) => `${row.first} (${row.firstGender}) + ${row.second} (${row.secondGender}) → ${row.child}`;
  return prosePage(
    guideHeading,
    "This Palworld breeding guide uses an ordinary pair and a special combination to show when parent genders matter in Palworld 1.0.",
    `${opening ? `${opening.body}\n\n  ` : ""}<h2>Which game version does the calculator cover?</h2>
  ${productionMode ? `<p>It covers <strong>Palworld ${escapeHtml(dataset.manifest.gameVersion)}</strong>. The calculator uses a roster and breeding tables normalized from <a href="/data-sources/">PalCalc v1.22.0</a>. That release number identifies the upstream data source, not a Palworld patch. Results may differ on later game versions.</p>` : fixtureMode ? `<p class="notice">This preview uses synthetic records and does not establish game-version coverage.</p>` : `<p>This preview uses candidate data for Palworld ${escapeHtml(dataset.manifest.gameVersion)}. Its source revision is <code>${escapeHtml(dataset.manifest.sourceRevision)}</code>, not the game version.</p>`}

  <h2>Check Lamball + Nitewing → Kelpsea</h2>
  ${confirmsKelpsea ? `<p><a href="${ordinary.pairUrl}">Open the Palworld 1.0 breeding calculator with both parents selected</a>. Lamball is Paldeck #${ordinary.firstNo} and Nitewing is #${ordinary.secondNo}. Look for <strong>Kelpsea</strong> under <strong>Expected offspring</strong>. This ordinary pair has no species-specific gender assignment in the table.${publishChecks ? ` <a href="${checksPath}">Compare this pairing with a special breeding recipe in Palworld 1.0</a>.` : ""}</p>
  <p>To check the result from the other direction, <a href="${ordinary.targetUrl}">find parent pairs for Kelpsea</a>. Select <strong>Show all</strong> if needed and look for Lamball and Nitewing together. Their order in the row does not matter.</p>` : `<p class="notice">The active dataset does not confirm the Kelpsea example in this heading. ${fixtureMode ? "This preview contains synthetic records only, not Palworld breeding results." : "Use the recorded result below rather than assuming that this example applies to your game."}</p>
  ${ordinary ? `<p>${isRequestedPair ? "The active table instead lists" : "A separate ordinary example available in this dataset is"} <strong>${ordinary.first} + ${ordinary.second} → ${ordinary.child}</strong>. <a href="${ordinary.pairUrl}">Check the recorded pair</a> or <a href="${ordinary.targetUrl}">see parents for ${ordinary.child}</a>.</p>` : `<p><a href="/#calculator">Open the two-parent calculator</a> to check a pair available in this build.</p>`}`}

  <h2>Have both parents? Check what will hatch</h2>
  <p>Open the <a href="/#calculator">Palworld Breeding Calculator 1.0</a> and select <strong>Parents → Child</strong>. Enter the English name or Paldeck number of each Pal in your Breeding Farm. Choose the exact variants from the suggestions, then select <strong>Calculate offspring</strong>.</p>
  <p>Read <strong>Expected offspring</strong> below the inputs. The calculator looks up the species in its versioned breeding records. It does not predict the traits of an individual hatchling. If you see two rows instead of one, check which parent is male and which is female.</p>
  <p>Still setting up your farm? <a href="/guide/breeding-basics/">Breeding basics</a> explains the parents, Cake, eggs and incubation.</p>

  <h2>Want Katress Ignis? Work back to the parents</h2>
  ${ignis ? `<p><a href="${homeTargetUrl(ignis)}">Find parents for Katress Ignis</a>. The calculator opens in <strong>Target → Parents</strong> with Katress Ignis selected. Under <strong>Direct parent combinations</strong>, read both names in each row, including any gender labels.</p>` : `<p class="notice">Katress Ignis is not available in this build’s roster. The target lookup cannot verify a parent pair for it here.</p><p><a href="/?mode=target#calculator">Open Target → Parents</a> to search the active roster.</p>`}
  <p>If you are trying to hatch your first Katress Ignis, skip any row that already requires one as a parent. Look for a pair you own, and use <strong>Show all</strong> if the first results do not include it.</p>
  ${confirmsVariants ? `<p>Look for <strong>Katress</strong> and <strong>Wixen</strong>, without variant suffixes. The gender beside each name is part of this recipe. The same two species also appear in a different recipe below.</p>` : ""}

  <h2>Why the same pair can produce Wixen Noct</h2>
  ${confirmsVariants ? `<p>Here the pair is Katress and Wixen, not Lamball and Nitewing. The two outcomes depend on which species is female. Match the genders of your actual Pals to one of these rows:</p>` : `<p class="notice">This build does not confirm both Katress Ignis and Wixen Noct as gender-dependent outcomes of Katress and Wixen. Do not infer a recipe or a hatch chance from the heading.</p>`}
  ${genderPair ? `<div class="short-answer"><strong>Recorded gender requirements</strong>${genderPair.outcomes.map((row) => `<p>${outcomeLine(row)}</p>`).join("")}</div>
  <p>${special ? "Check the gender labels in the direct lookup." : `<a href="${genderPair.pairUrl}">Compare both Katress and Wixen results</a>.`} Swapping Parent 1 and Parent 2 does not change the genders of the Pals. These rows describe conditions, not the odds of hatching one child or the other.${noct ? ` You can also <a href="${homeTargetUrl(noct)}">check Wixen Noct’s parent list</a>.` : ""}</p>` : `<p>When the calculator displays <strong>Gender-dependent offspring</strong>, use the row that matches your parents. Changing their order in the input fields is not the same as changing which species is male or female.</p>`}
  ${special ? `<p>A separate special combination in this dataset is <strong>${special.first} + ${special.second} → ${special.child}</strong>. <a href="${special.pairUrl}">Check this special pair</a> in the calculator.</p>` : ""}

  <h2>Missing a parent? Plan from your Palbox</h2>
  <p>${ignis ? `<a href="${plannerUrl(ignis)}">Open the Chain Planner with Katress Ignis as your target</a>` : `<a href="/chain/#chain-planner">Open the Chain Planner</a>`}. Your saved Palbox selection stays in this browser. Add any other species you own with <strong>Add to my Palbox</strong>, choose your exclusions and select <strong>Build my shortest chain</strong>.</p>
  <p><strong>The planner skips gender-specific combinations.</strong> It searches by species, not by the genders of individual Pals. A direct pair can therefore appear in the calculator even when the planner finds no route to the same target.</p>
  ${confirmsVariants && katress && wixen ? `<p>If you own Katress but need Wixen, <a href="${plannerUrl(wixen)}">plan a route to Wixen</a> first. If you own Wixen instead, <a href="${plannerUrl(katress)}">plan a route to Katress</a>. Keep the offspring needed for later steps. Once you have both parents, check their genders against the Katress Ignis row before using Cake.</p>` : `<p>Try the missing parent as a temporary target. If the planner finds a route, hatch and keep the offspring needed in later steps, then return to the direct pair and check its requirements.</p>`}
  <p>For another goal, <a href="/chain/">start a chain from your own Palbox</a> or follow the <a href="/how-to-use/">calculator walkthrough</a>.</p>

  <h2>If your hatch differs, check the variant and game version</h2>
  <ol class="breeding-steps">
    <li><strong>Match the full names.</strong> Katress and Katress Ignis are different selections. Check both parents’ names and variant suffixes against the Pals in your Breeding Farm.</li>
    <li><strong>Match the gender labels.</strong> If the result lists alternatives, compare each label with the correct species. Use <a href="/combos/">All Combos</a> to check the offspring’s parent list as well.</li>
    <li><strong>Compare game versions.</strong> Check the version on your result against the version you play. The 1.0 label does not establish support for every later patch. A disagreement alone does not tell you which version changed a pairing.</li>
    <li><strong>Check the source revision.</strong> Compare the dataset version, generated date and verification status with <a href="/data-sources/">Data Sources</a>. Review the known gaps. Agreement between source tables does not mean every pair was tested in-game.</li>
  </ol>
  <p><strong>No validated result</strong> means the active data cannot provide an answer for that selection. Check whether both parents are breedable and available in the roster rather than substituting an estimated child.</p>
  <h3>Breeding calculator questions</h3>${faqDetails(guideFaq)}`,
    opening?.lead
  );
};

// Require the approved launch tables, pinned recipe expectations and rank
// samples. Diagnostic observations alone cannot publish a recipe or a link.
const checksPath = "/breeding/1-0-checks/";
const checksEvidence = productionMode ? buildBreedingEvidence(dataset) : null;
const publishChecks = checksEvidence?.ok === true && checksEvidence.publishable === true;

const palcalcHeading = "PalCalc or a browser breeding calculator?";
const palcalcBody = prosePage(
  palcalcHeading,
  "Use the browser tools to plan from Pals you select without uploading a save, or use the PalCalc desktop app to start from a compatible save.",
  `<p>Open the <a href="/chain/#chain-planner">Chain Planner</a> when you know which Pal you want but are missing a parent. If you already have both parents for your next egg, go straight to <a href="/#calculator">Parents → Child on the homepage</a> to see what will hatch.</p>

  <h2>Looking for PalCalc?</h2>
  <p>If you searched for “pal calc” to find the desktop app, start with <a href="https://github.com/tylercamp/palcalc">tylercamp/palcalc on GitHub</a>. The upstream repository has the documentation, source code, releases and setup instructions. If you want to plan from a short list of Pals you already own without installing an app, use this site’s browser planner instead.</p>

  <h2>What you need for each route</h2>
  <div class="mode-guide-grid">
    <article><h3>PalCalc desktop app</h3><p>For a save-based plan, install a release that supports your setup, select a compatible Palworld save and choose the Pal you want to breed. The app can read the Pals in that save, so you do not have to enter their species one by one. Check the upstream requirements and release notes before installing.</p></article>
    <article><h3>Browser Chain Planner</h3><p>Open the <a href="/chain/">Chain Planner</a>, choose a target species and manually add the species you already own. Choose any exclusions, then select <strong>Build my shortest chain</strong>. Your list stays in this browser; there is no save-file upload. The planner uses species rather than individual Pals and skips gender-specific combinations.</p></article>
  </div>

  <h2>One target, two ways to plan</h2>
  ${example ? `<p>Suppose you want to breed <strong>${example.target}</strong> and have <strong>${example.parentA}</strong> and <strong>${example.parentB}</strong> to start with.</p>
  <p><strong>In PalCalc:</strong> Select the save containing those Pals and set ${example.target} as the target. Review the suggested parents against your save; a larger roster or different search settings can produce a different route.</p>
  <p><strong>In the browser:</strong> Set ${example.target} as the target, add only ${example.parentA} and ${example.parentB}, and leave both exclusions off. You can also <a href="${chainExampleUrl}">run the two-step example</a> without changing your saved Palbox.</p>
  <ol class="breeding-steps"><li><strong>${example.parentA} + ${example.parentB} → ${example.child}</strong>. Hatch and keep ${example.child} as a parent for step 2.</li><li><strong>${example.child} + ${example.partner} → ${example.target}</strong>.</li></ol>` : `<p>For the same target, select a compatible save in PalCalc or manually add your starting Pals in the browser planner. This preview does not publish a verified two-step route.</p>`}

  <h3>Already have Nyafia? Skip the first pairing</h3>
  ${example ? `<p>Keep <strong>${example.target}</strong> as the target in both runs and leave both exclusions off. Change only whether ${example.child} is available at the start:</p>
  <ul>
    <li><strong>Without a usable ${example.child}:</strong> Select only <strong>${example.parentA}</strong> and <strong>${example.parentB}</strong>. The planner shows <strong>2 breeding steps</strong>. The first egg gives you ${example.child}, not ${example.target}.</li>
    <li><strong>With a usable ${example.child}:</strong> Select only <strong>${example.parentA}</strong>, <strong>${example.parentB}</strong> and <strong>${example.child}</strong>. The planner shows <strong>1 breeding step</strong>. Skip the ${example.parentA} and ${example.parentB} pairing and use ${example.child} with ${example.partner}.</li>
  </ul>
  <p>To make the comparison manually after trying the preset, select <strong>Return to my Palbox</strong>. Enter ${example.target} in <strong>Target Pal</strong>. In <strong>Owned Pals</strong>, search for each starter, choose the exact suggestion and select <strong>Add to my Palbox</strong>. If you already have a saved list you want to keep, use a separate browser profile for this experiment: removing a selected Pal also removes it from that browser’s saved list.</p>
  <p>Build the route with the first list, then add ${example.child} and build it again. Don’t select ${example.child} merely because you plan to hatch it: the planner treats every selected species as already available. Don’t add ${example.target} to the list either, or the planner will report that it’s already in your Palbox instead of showing a route.</p>` : `<p>The comparison is unavailable in this build. To try the same planning method with a supported target, run the planner with the Pals you can actually breed, then add a missing intermediate only once you have a usable one. Keep the target and exclusions the same so you can see whether adding that Pal removes an earlier pairing.</p>`}

  <h2>Check the first pair in your browser</h2>
  <p>Open the <a href="/">browser breeding calculator</a> to check an egg from two parent species without installing an app. If a pair has different outcomes by gender, compare the listed alternatives.</p>
  ${example ? `<ol class="breeding-steps"><li><a href="${example.pairUrl}">Open the first pair with both parents selected</a>, or select <strong>${example.parentA}</strong> for Parent 1 and <strong>${example.parentB}</strong> for Parent 2.</li><li>Select <strong>Calculate offspring</strong>. The expected child in this dataset is <strong>${example.child}</strong>. Note the game version and source revision below the result.</li><li>Open <a href="${example.targetUrl}">${example.child} as the target</a>. Expand the combinations if needed and find the same two parents. This checks the same relationship from the opposite direction.</li></ol>` : ""}
  <p>If you know the offspring you want but not the parents, use <a href="/combos/">All Combos</a> to compare direct parent pairs. Its one-parent search also lists possible partners and children.</p>

  <h3>Check the remaining pair</h3>
  ${example ? `<p><a href="${example.finalPairUrl}">Open the remaining pair on the homepage</a>, or select <strong>${example.child}</strong> as Parent 1 and <strong>${example.partner}</strong> as Parent 2. If you’re reusing the first lookup, replace its inputs with these two names: ${example.partner} stays in the recipe, but ${example.parentA === example.partner ? example.parentB : example.parentA} does not. Select <strong>Calculate offspring</strong> and look for <strong>${example.target}</strong> under <strong>Expected offspring</strong>. That’s the name after the arrow in the final row of both plans.</p>` : `<p>Read the two names before the arrow in your last planner row, then enter them in <a href="/#calculator">Parents → Child</a>. Compare the name under <strong>Expected offspring</strong> with the name after the arrow. This build cannot demonstrate that check for the Felbat example.</p>`}
  <p>A species match doesn’t tell you whether your individual Pals can breed. Check that you have a male and a female and that they meet any gender requirements shown in the direct lookup. Reversing the order of the fields won’t fix two Pals of the same sex. The result names the offspring species, not its passive skills or the number of eggs you might need to get a hatchling you want to keep.</p>

  <h2>Why game and project versions differ</h2>
  <p>Palworld Breeding Combos is an independent, unofficial fan tool, not the PalCalc project or a web edition of its application. This site uses its own browser lookups over a versioned dataset normalized from PalCalc’s roster and breeding tables.</p>
  <p>The October 2026 production update pinned <strong>PalCalc v1.22.0</strong> at commit <code>8566b9addf72e62bc424c59293afd97eacb038ec</code>. Palworld 1.0 is the game version; v1.22.0 identifies the upstream project release. A new upstream release does not automatically change the results here.</p>
  ${fixtureMode ? "" : `<p>The dataset in this build is <code>${escapeHtml(dataset.manifest.datasetVersion)}</code> for Palworld <code>${escapeHtml(dataset.manifest.gameVersion)}</code>, with source revision <code>${escapeHtml(dataset.manifest.sourceRevision)}</code>. Its verification status is <strong>${escapeHtml(dataset.manifest.verificationStatus)}</strong>.</p>`}
  <p>The normalization includes a separately reviewed Astralym record and keeps the older Snock Lux name as an alias for Snock Terra. Roster values and comparable unique combinations were cross-checked against Palworld Tools; selected records were also checked in PalDB. These checks do not establish that every outcome was tested in-game or that a different patch will match. See <a href="/data-sources/">Data Sources and Version History</a> for the review record and known gaps.</p>
  ${publishChecks ? `<p>Want to check how the records translate into an egg? <a href="${checksPath}">Compare an ordinary breeding pair with a special combination in Palworld 1.0</a> and open both results in the browser calculator.</p>` : ""}
  <h3>When a lookup does not match</h3>
  <details open><summary>Why can’t I find a Pal?</summary><p>Choose a suggestion by English name or Paldeck number. Check the variant as well as the base name. An older name may have changed, and a Pal added in a later game patch may not be in this roster.</p></details>
  <details><summary>Why does another calculator show a different child?</summary><p>Compare the game version, source revision and exact parent variants. If the result lists gender-dependent offspring, match the parent genders too. A difference in source versions is a reason to investigate, not proof that either result is wrong.</p></details>
  <details><summary>Why is a direct pair missing from my chain?</summary><p>The planner starts with your selected species, applies your exclusions and skips gender-specific combinations. Check the direct pair separately, then add any missing starting Pals or relax an exclusion you can actually meet.</p></details>
  <p>For help with the fields, follow <a href="/how-to-use/">How to Use the Calculator</a>. If you are still setting up a Breeding Farm, start with <a href="/guide/breeding-basics/">breeding basics, Cake and eggs</a>.</p>`
);

const confirmsFelbatWalkthrough = (() => {
  const [nyafiaParent, dinossomLux, felbat] = ["Nyafia", "Dinossom Lux", "Felbat"]
    .map((name) => dataset.pals.find((pal) => pal.name === name));
  if (!nyafiaParent?.breedable || !dinossomLux?.breedable || !felbat || !dataset.combinations) return false;
  const [a, b] = [nyafiaParent.id, dinossomLux.id].sort();
  const matches = dataset.combinations.filter((row) => row.parentAId === a && row.parentBId === b);
  return matches.length === 1 && matches[0].childId === felbat.id;
})();

const howToBody = prosePage(
  "How to Use the Palworld Breeding Calculator",
  "Choose the workflow that matches what you know, then follow a short example from input to result.",
  `<h2>Check the same egg both ways</h2>
  <div class="short-answer"><strong>Start here</strong><p>Here’s how to use the Palworld breeding calculator to check one egg twice: start with Nyafia and Dinossom Lux to see what hatches, then start with Felbat to look for those same parents together.</p></div>
  ${confirmsFelbatWalkthrough ? "" : `<p class="notice">This build’s dataset does not confirm Nyafia and Dinossom Lux as a Felbat pair. Follow the example with a dataset that includes the recorded pair, or try two Pals from the current roster.</p>`}
  <h2>Enter Nyafia and Dinossom Lux</h2>
  <ol class="breeding-steps">
    <li>Open <a href="/#calculator">Parents → Child on the homepage</a>.</li>
    <li>Type <strong>Nyafia</strong> in <strong>Parent 1</strong> and <strong>Dinossom Lux</strong> in <strong>Parent 2</strong>. Pick the exact name from each field’s suggestions, especially the <strong>Lux</strong> variant.</li>
    <li>Select <strong>Calculate offspring</strong>. Below the inputs, check for <strong>Felbat</strong> under <strong>Expected offspring</strong>.</li>
  </ol>
  <h2>Find the pair in Felbat’s parent list</h2>
  <ol class="breeding-steps">
    <li>Switch to <a href="/?mode=target#calculator">Target → Parents on the homepage</a>. In <strong>Target Pal</strong>, enter <strong>Felbat</strong>, choose its suggestion and select <strong>Find parent combinations</strong>.</li>
    <li>Under <strong>Direct parent combinations</strong>, confirm that the heading says <strong>Felbat</strong>. The list starts with up to 24 pairs. If the count shows more pairs than are visible, select the <strong>Show all</strong> button below the rows; its label includes the total number of combinations.</li>
    <li>Look for <strong>Nyafia</strong> and <strong>Dinossom Lux</strong> on the same row, separated by a plus sign. Either order matches. If a row shows gender labels, read each label next to its parent’s name.</li>
  </ol>
  <h2 id="pair-not-visible">What if the pair isn’t visible?</h2>
  <ul>
    <li><strong>Check the count first.</strong> If it still shows only part of the list, expand the results before searching for either name. Running the lookup again can bring back the shorter list. Palbox exclusions belong to the Chain Planner; they do not filter this list.</li>
    <li><strong>Check the selections.</strong> If the result heading isn’t Felbat, or you get <strong>No validated result</strong>, choose Felbat from the suggestions and run the lookup again. On the forward lookup, make sure you picked Dinossom Lux, not Dinossom.</li>
    <li><strong>Check the data version.</strong> If the pair is still missing when the count shows the full list, rerun the forward lookup and compare the game version and dataset shown with both results. Don’t assume the pair is confirmed if the two lookups disagree.</li>
  </ul>
  <h2>Try your own pair</h2>
  <p>Pick two Pals in <a href="/#calculator">Parents → Child</a> and calculate their offspring. Then enter that offspring in <a href="/?mode=target#calculator">Target → Parents</a>, expand the list if needed and look for your original pair. If you only know one parent, use All Combos; if no direct pair fits your Palbox, try the Chain Planner below.</p>
  <h2>One parent stays on All Combos</h2>
  <h2>3. Start with one parent</h2>
  <ol class="breeding-steps"><li>Open <a href="/combos/">All Combos</a>.</li><li>Enter a Pal you already know.</li><li>Select <strong>Find partners and offspring</strong>, or press Enter.</li><li>Review each partner and the child that pair can produce.</li></ol>
  <h2>Chain from the Palbox</h2>
  <h2>4. Build a breeding chain from your Palbox</h2>
  <ol class="breeding-steps"><li>Open the <a href="/chain/">Chain Planner</a> and choose your target Pal.</li><li>Search for each Pal you already own and select <strong>Add to my Palbox</strong>.</li><li>Optionally exclude legendary or unavailable Pals.</li><li>Select <strong>Build my shortest chain</strong>.</li><li>Keep each child that appears as a parent in a later step.</li></ol>
  <p>Your selected Palbox list stays in this browser. The site does not require a save-file upload. If you were looking for the upstream project, <a href="/palcalc/">compare PalCalc with this browser lookup</a> before choosing a tool.</p>
  <h2>Key terms in plain English</h2>
  <dl class="term-glossary"><div><dt>Pal</dt><dd>A creature used in battle, base work or breeding.</dd></div><div><dt>Parent</dt><dd>One of the two Pals placed in the Breeding Farm.</dd></div><div><dt>Target Pal</dt><dd>The species you want the egg to produce.</dd></div><div><dt>Palbox</dt><dd>The Pals you already own in your save.</dd></div><div><dt>Offspring</dt><dd>The child Pal that comes from the egg.</dd></div><div><dt>Breeding chain</dt><dd>Several steps where one child becomes a later parent.</dd></div></dl>
  <h2>Common problems</h2>
  <details><summary>The Chain Planner cannot find a route</summary><p>Add more starting Pals or remove one route constraint. A target may not be reachable from a very small Palbox list.</p></details>
  <details><summary>An older guide shows a different result</summary><p>Check the game version, dataset version and verification status shown with the result. Older guides may use a different roster or exception table.</p></details>
  <details><summary>Do I need to upload my save?</summary><p>No. Add owned Pals manually. The list is stored locally in this browser and can be removed with <strong>Clear my Palbox</strong>.</p></details>
  <h2>Learn more</h2><p>Read the <a href="/guide/breeding-basics/">beginner breeding guide</a> for game terminology, the full <a href="/guide/">Breeding Guide</a> for mechanics, or <a href="/data-sources/">Data Sources</a> for the active version and verification boundary.</p>`
);

const breadcrumbs = (path, name) => ({ "@type":"BreadcrumbList", "itemListElement":[
  { "@type":"ListItem", "position":1, "name":"Calculator", "item":origin },
  { "@type":"ListItem", "position":2, "name":name, "item":`${origin}${path}` }
] });
const graph = (...items) => ({ "@context":"https://schema.org", "@graph":items });
const howToSchema = { "@type":"HowTo", "name":"How to Use the Palworld Breeding Calculator", "step":[
  { "@type":"HowToStep", "name":"Check the same egg both ways", "text":"Start with two parents, then look up the offspring to compare its direct parent pairs." },
  { "@type":"HowToStep", "name":"Enter Nyafia and Dinossom Lux", "text":"Choose Nyafia as Parent 1 and Dinossom Lux as Parent 2. Select Calculate offspring and check for Felbat." },
  { "@type":"HowToStep", "name":"Find the pair in Felbat’s parent list", "text":"In Target → Parents, choose Felbat and select Find parent combinations. Expand the list if needed and check that Nyafia and Dinossom Lux appear in the same row." },
  { "@type":"HowToStep", "name":"What if the pair isn’t visible?", "text":"Check the displayed pair count, the exact Pal selections, and the game and dataset versions shown with the results." },
  { "@type":"HowToStep", "name":"Try your own pair", "text":"Calculate the offspring of two other Pals, then look up that offspring and find your original pair." }
] };
const webApp = (name, url) => ({ "@type":"WebApplication", name, url, "applicationCategory":"GameApplication", "operatingSystem":"Any", "isAccessibleForFree":true });
const article = (name, path) => ({ "@type":"Article", "headline":name, "mainEntityOfPage":`${origin}${path}`, "author":{ "@type":"Organization", "name":"Palworld Breeding Combos" } });
const faqPage = (entries) => ({
  "@type":"FAQPage",
  mainEntity: entries.map(([name, text]) => ({ "@type":"Question", name, acceptedAnswer:{ "@type":"Answer", text } }))
});
const faqDetails = (faq) => faq.mainEntity.map(({ name, acceptedAnswer }, index) =>
  `<details${index === 0 ? " open" : ""}><summary>${escapeHtml(name)}</summary><p>${escapeHtml(acceptedAnswer.text)}</p></details>`
).join("");
const homeFaq = faqPage([
  ["What does this Palworld 1.0 breeding calculator cover?", "It uses a pinned Palworld 1.0 roster and breeding combinations to look up offspring species. The 1.0 label refers to the game data, not a promise of support for every later patch. Check the game version and dataset revision shown with your result."],
  ["How do I check an egg or find parents for a specific Pal?", "Use Parents → Child for two known parents. Choose Target → Parents to compare direct pairs for a Pal you want, or One Parent to see possible partners and their offspring. Check any gender notes before breeding."],
  ["Can I start with only the Pals I own?", "Yes. Select Owned Pals → Chain, add your starting species and choose a target. The planner can use offspring from earlier steps as parents later in the route. Your selected Palbox list stays in this browser."],
  ["Why does an old breeding guide show a different result?", "An older guide may use another roster or different special combinations. Compare the parent variants, any gender requirements and the source revision before spending Cake."],
  ["Is this an official Palworld tool?", "No. Palworld Breeding Combos is an independent, unofficial fan-made tool and is not affiliated with or endorsed by Pocketpair."]
]);
const guideFaq = faqPage([
  ["Which game version does the Palworld Breeding Calculator 1.0 guide use?", "The published examples use the site’s pinned Palworld 1.0 breeding records. Check the game version and source revision on your result before using it for a different patch."],
  ["How can I tell an ordinary pair from a special combination?", "An ordinary pair follows the usual breeding-power rule. A special combination assigns an offspring to an exact pair and may depend on parent genders. The calculator reads recorded outcomes, so a special pair can still be labeled versioned lookup when its source table does not mark the exception separately."],
  ["Can I start with the Pal I want to hatch?", "Yes. Use Target → Parents to find direct pairs for that offspring. Match both names, including variant suffixes, and check any gender notes on the pair you plan to use."]
]);
const chainFaq = faqPage([
  ["How do I find a breeding chain from Pals I own to a target?", "Choose your Target Pal, add each starting species with Add to my Palbox, then select Build my shortest chain. The planner starts with your selected Pals and searches for offspring that can become parents in later generations."],
  ["What if I don’t own a parent listed in a later step?", "Check the earlier rows: if one produces that Pal, hatch it first and use it in the later pair. If you can’t make the earlier pair, look up direct parents for the missing Pal or search for it as a temporary target. Once you have it, add it to your Palbox and plan again for your original target."],
  ["Will the two-step example overwrite my saved Palbox?", "No. The example uses its own temporary starting Pals and leaves your saved selection alone. Choose Return to my Palbox to resume planning with your list. If you already own the target, your own plan returns no breeding steps."],
  ["Which combinations can the planner use?", "It uses combinations without a specific gender requirement for either parent. The legendary and unavailable or unbreedable exclusions apply to both parents and the child of each proposed step. The planner does not check the individual Pals in your save."],
  ["Does shortest mean the fewest eggs?", "Not necessarily. The search stops at the first generation that reaches the target. A route can need several breeding steps in one generation, and the planner does not optimize Cake, time or individual traits."],
  ["Why was no route found?", "No eligible route reached the target from the selected species under the current limits. Add more owned Pals, check the target variant or relax an exclusion and try again. A gender-specific pair may appear in direct lookup even though the chain search skips it."]
]);
const beginnerFaq = { "@type":"FAQPage", "mainEntity":[
  { "@type":"Question", "name":"What is a Pal in Palworld?", "acceptedAnswer":{ "@type":"Answer", "text":"A Pal is a creature players can catch, use in battle, assign to base work, and use as a parent in the breeding system." } },
  { "@type":"Question", "name":"What does target Pal mean?", "acceptedAnswer":{ "@type":"Answer", "text":"The target Pal is the species you want a breeding egg to produce." } },
  { "@type":"Question", "name":"What is a Palbox?", "acceptedAnswer":{ "@type":"Answer", "text":"Palbox is the familiar name for the collection of Pals a player already owns and can choose from." } },
  { "@type":"Question", "name":"What is a breeding chain?", "acceptedAnswer":{ "@type":"Answer", "text":"A breeding chain is a series of breeding steps in which an offspring from one pair becomes a parent in a later step." } }
] };

const interactiveCombosBody = combosBody
  .replace("data-target-select required>", "data-target-select required><button class=\"button primary full lookup-button\" type=\"button\" data-run-target>Find parent combinations</button>")
  .replace("data-one-parent required>", "data-one-parent required><button class=\"button secondary full lookup-button\" type=\"button\" data-run-one-parent>Find partners and offspring</button>");

// The beginner walkthrough specifically keeps Dinossom Lux for the second egg.
const beginnerExample = example?.partner === "Dinossom Lux" ? example : null;

const pages = [
  ["/", document({ path:"/", title:"Palworld Breeding Calculator 1.0 – Find Offspring or Parents", description:"Enter two parents to see their offspring, or pick a target Pal to find its parent pairs. An independent Palworld 1.0 calculator using versioned PalCalc data.", active:"calculator", interactive:true, body:homeBody(), schema:graph({ "@type":"WebSite", "name":"Palworld Breeding Combos", "url":origin }, webApp("Palworld Breeding Calculator 1.0", origin), homeFaq) })],
  ["/combos/", document({ path:"/combos/", title:"Palworld Breeding Combos 1.0 – Search Parent Pairs", description:"Browse Palworld breeding combos by target Pal and compare validated parent pairs.", active:"combos", interactive:true, body:interactiveCombosBody, schema:graph({ "@type":"CollectionPage", "name":"Palworld Breeding Combos", "url":`${origin}/combos/` }, { "@type":"ItemList", "itemListElement":dataset.pals.map((pal, index) => ({ "@type":"ListItem", "position":index + 1, "name":pal.name })) }, breadcrumbs("/combos/", "All Combos")) })],
  ["/chain/", document({ path:"/chain/", title:"Palworld Breeding Chain Calculator | Plan From Your Palbox", description:"Choose a target and add the Pals you own. See which offspring to keep as the next parent, or follow a two-step example to breed Felbat.", active:"chain", interactive:true, body:chainBody(), schema:graph(webApp("Palworld Breeding Chain Calculator", `${origin}/chain/`), chainFaq, breadcrumbs("/chain/", "Chain Planner")) })],
  ["/palcalc/", document({ path:"/palcalc/", title:"PalCalc vs. Browser Breeding Calculator – Palworld 1.0", description:"Looking for PalCalc? Find the upstream GitHub project, compare it with this independent browser lookup and try a parent pair using pinned Palworld 1.0 data.", active:"guide", body:palcalcBody, schema:graph(article(palcalcHeading, "/palcalc/"), breadcrumbs("/palcalc/", "PalCalc Guide")) })],
  ["/how-to-use/", document({ path:"/how-to-use/", title:"How to Use the Palworld Breeding Calculator", description:"Learn how to use the Palworld breeding calculator, reverse combo lookup and Chain Planner with step-by-step examples for Palworld 1.0.", active:"how-to", body:howToBody, schema:graph(howToSchema, breadcrumbs("/how-to-use/", "How to Use")) })],
  ["/guide/", document({ path:"/guide/", title:"Palworld 1.0 Breeding Calculator Guide: When Gender Matters", description:"See why Katress and Wixen can hatch either Katress Ignis or Wixen Noct. Match the parents’ genders, then check the pair in the calculator.", ogTitle:"Palworld Breeding Calculator 1.0 – Eggs, Parents & Chains", ogDescription:"Use the Palworld 1.0 breeding calculator to check an ordinary pair, compare gender requirements for a special combination and plan from your Palbox.", active:"guide", body:guideBody(), schema:graph(article(guideHeading, "/guide/"), guideFaq, breadcrumbs("/guide/", "Breeding Guide")) })],
  ["/guide/breeding-basics/", document({ path:"/guide/breeding-basics/", title:"Palworld Breeding for Beginners – Pals, Cake & Eggs", description:"A plain-English Palworld breeding guide explaining Pals, parents, Cake, eggs, Palbox, target Pals and breeding chains before you use a calculator.", active:"guide", body:prosePage("Palworld Breeding for Beginners","To breed in Palworld, assign one male and one female Pal to a Breeding Farm, supply Cake, and incubate the egg they produce.",`<div class="short-answer"><strong>Start with the pair</strong><p>${beginnerExample ? `<a href="${beginnerExample.pairUrl}">Open the calculator with ${beginnerExample.parentA} and ${beginnerExample.parentB} selected</a>. Look for ${beginnerExample.child} under Expected offspring.` : `<a href="/#calculator">Open the two-parent calculator</a> and choose two Pals from the active roster. This preview does not include the validated Felbat route.`} The calculator predicts the offspring species. Check the actual Pals in your game to see whether you have a male and a female that can make the egg.</p></div><h2>What kind of game is Palworld?</h2><p>Players explore an open world, catch creatures called Pals, build bases, gather resources and use Pals in combat or base work. Breeding is one part of that larger game. The <a href="https://store.steampowered.com/app/1623730/Palworld/">official store overview</a> introduces the survival, building, production and breeding features.</p><h2>How Palworld breeding works in plain English</h2><ol class="breeding-steps"><li><strong>Choose two Pals as parents.</strong> These are the two creatures you place in the Breeding Farm.</li><li><strong>Provide Cake.</strong> Cake is the in-game item used by the breeding process.</li><li><strong>Wait for an egg.</strong> The parent combination determines which species the egg can produce.</li><li><strong>Incubate the egg.</strong> The egg becomes the offspring, or child Pal.</li></ol><p>You do not need to memorize the hidden breeding rules. Start with what you know: two parents, one target Pal, or the Pals already available in your save.</p>
  <h2 id="first-egg">The first egg in a two-step breeding chain</h2>
  <p>A two-step chain is a useful way to learn Palworld breeding for beginners: the first egg gives you a missing parent, not your final target. Read both pairings before starting. If an original parent appears in the second pairing, keep that Pal available rather than assuming you are done with it once the first egg is laid.</p>
  ${beginnerExample ? `<ol class="breeding-steps">
    <li><strong>${beginnerExample.parentA} + ${beginnerExample.parentB} → ${beginnerExample.child}</strong>. Use the opening link to see the first result in <strong>Parents → Child</strong>. In-game, breed the starting pair and incubate its egg. Keep the ${beginnerExample.child} that hatches and set aside the original ${beginnerExample.partner} for the next pairing.</li>
    <li><strong>${beginnerExample.child} + ${beginnerExample.partner} → ${beginnerExample.target}</strong>. <a href="${beginnerExample.finalPairUrl}">Open the second pair in the same calculator mode</a>. Or stay on <strong>Parents → Child</strong>, set Parent 1 to ${beginnerExample.child} and Parent 2 to ${beginnerExample.partner}, and select <strong>Calculate offspring</strong>. Look for ${beginnerExample.target} under <strong>Expected offspring</strong>. ${beginnerExample.parentB} is not part of this second pair.</li>
  </ol>` : ""}
  <p>Before assigning the first pair, open your Palbox in-game and select each individual. Look at the sex symbol beside its name in the Pal’s details: ♂ means male and ♀ means female. If you have more than one Pal of a species, check the specific copy you plan to assign, not just the first one you find. Match the full species name too; the base species and a named variant are different calculator selections.</p>
  <p>Once you have the correct starting pair, assign both to the same Breeding Farm and put Cake in the storage box attached to that farm. Collect the egg from the farm and place it in an Egg Incubator. Finish the hatch and inspect the new Pal before changing out the parents. An egg in the incubator is not yet a Pal you can assign to the next pairing.</p>
  <h2>Can the hatchling breed with the parent you kept?</h2>
  <p>Yes. Being related does not stop a hatchling and its parent from breeding in Palworld. What matters is whether the two species can produce the offspring you want and whether the two individuals meet the pairing requirements. For a pair with no species-specific sex assignment, either species can be the male, but the other must be female. If a result lists a particular sex beside a species, that is the assignment you need to match in-game.</p>
  ${beginnerExample ? `<p>Check the sex of the new ${beginnerExample.child} against the original ${beginnerExample.partner}. A female ${beginnerExample.child} can pair with a male ${beginnerExample.partner}, and a male ${beginnerExample.child} can pair with a female ${beginnerExample.partner}. If they are compatible, take ${beginnerExample.parentB} out of the Breeding Farm and put ${beginnerExample.child} in its place. You do not need to hatch a second ${beginnerExample.child} just because the first one is breeding with its parent.</p>` : `<p>For a second pairing that uses one of the original parents, compare the hatchling’s symbol with the symbol on that specific parent. If the two meet the second recipe’s requirements, remove the starting Pal that does not appear in the second recipe and assign the hatchling in its place.</p>`}
  <h2>If both Pals are the same sex</h2>
  <p>Swap one of the individuals, not the order of the calculator inputs. Look in your Palbox for another Pal of the exact species and variant you need, with the opposite sex to the Pal you are keeping. If the first pair is the one that cannot breed, make that replacement before waiting for an egg. Repeating the same assignment with the same two individuals will not fix it.</p>
  ${beginnerExample ? `<p>For example, if your ${beginnerExample.child} and original ${beginnerExample.partner} are both male, use a female ${beginnerExample.partner} if you already have one and want to keep that hatchling. A regular Dinossom is not a substitute for ${beginnerExample.partner}. If you only have the original male ${beginnerExample.partner}, keep it and return it to the farm with the original ${beginnerExample.parentB}. Hatch another ${beginnerExample.child} and check for a female before trying the second pairing. If the original ${beginnerExample.partner} is female, you need a male ${beginnerExample.child} instead.</p>` : `<p>If the hatchling and retained parent are the same sex, check for an opposite-sex copy of either required species before making another egg. If you already own a suitable copy of the retained parent’s species, you can keep the hatchling and use that copy instead.</p>`}
  <p>Hatch again when you plan to keep the original parent and do not already have a compatible copy of the hatchling’s species. If you have another egg from the correct first pair, incubate it before using more Cake. Check each new hatchling in the Palbox: another egg gives you another chance at the sex you need, not a promise that the next one will match. You can save the first hatchling for another pairing instead of discarding it.</p>
  <h2>Check the pair before you try again</h2>
  <ol class="breeding-steps">
    <li><strong>Confirm the next offspring.</strong> Run the next two species in Parents → Child. If you replaced only an individual and kept the same species and variant, the lookup uses the same species pair. If you changed a species or variant, calculate again instead of assuming the offspring stays the same.</li>
    <li><strong>Confirm the two individuals.</strong> Match the names and sex symbols in the Palbox to the Pals you actually assign. For gender-dependent results, match the label beside each species to the corresponding Pal. If you get no validated result, check the selections and game version before relying on the pairing.</li>
    <li><strong>Confirm the farm is ready.</strong> If the pair is compatible but no egg is appearing, check that both intended Pals are assigned to the same Breeding Farm and that its box has Cake. If the farm has already produced an egg, collect and incubate it before starting over.</li>
  </ol>
  <h2>Beginner glossary</h2><dl class="term-glossary"><div><dt>Pal</dt><dd>A creature you can catch, use in battle, assign to base work or use for breeding.</dd></div><div><dt>Parent</dt><dd>One of the two Pals placed in the Breeding Farm.</dd></div><div><dt>Offspring or child</dt><dd>The Pal that comes from the egg.</dd></div><div><dt>Target Pal</dt><dd>The species you want the egg to produce.</dd></div><div><dt>Parent combination</dt><dd>A specific pair of Pals and the child that pair can produce.</dd></div><div><dt>Palbox</dt><dd>The Pals you already own and can choose from in your save.</dd></div><div><dt>Cake</dt><dd>The in-game item used for breeding.</dd></div><div><dt>Breeding chain</dt><dd>Several breeding steps where one child becomes a parent in the next step.</dd></div><div><dt>Legendary Pal</dt><dd>A rare, late-game Pal that a newer save may not have yet.</dd></div><div><dt>Data version</dt><dd>The game roster and breeding data used by this calculator.</dd></div></dl><h2>Which calculator mode should I use?</h2><div class="mode-guide-grid"><article><h3>I have two parents</h3><p>Open the <a href="/#calculator">Parents → Child calculator</a> to see which Pal they produce.</p></article><article><h3>I want a specific Pal</h3><p>Open <a href="/combos/">Target → Parents</a> to see direct parent combinations.</p></article><article><h3>I only know one parent</h3><p>Use <a href="/combos/?mode=one-parent">One Parent</a> to explore possible partners and children.</p></article><article><h3>I want to use Pals I own</h3><p>Open the <a href="/chain/">Chain Planner</a> to build a route from your Palbox.</p></article></div><h2>Why can an old guide show a different result?</h2><p>The roster, exceptions or source data may belong to another game version. Check the version and verification details shown beside a result before spending Cake. See <a href="/data-sources/">Data Sources and Version History</a> for the current boundary.</p><p>If a guide mentions PalCalc, <a href="/palcalc/">compare PalCalc with this browser calculator</a> to understand where the breeding data comes from and which tool to open.</p><h2>Beginner questions</h2><details open><summary>Do I need to understand the breeding formula?</summary><p>No. Choose the workflow that matches what you know and let the calculator search the current dataset.</p></details><details><summary>Does Palbox mean I must upload my save?</summary><p>No. On this site, you manually select Pals you already own. The list stays in this browser and is not uploaded.</p></details><details><summary>Is the shortest chain always the easiest?</summary><p>Not always. A short route may still use rare parents, so apply the available exclusions and check each step against your save.</p></details><details><summary>Is this an official Palworld website?</summary><p>No. This is an independent, unofficial fan-made calculator and is not affiliated with or endorsed by Pocketpair.</p></details>`), schema:graph(article("Palworld Breeding for Beginners", "/guide/breeding-basics/"), beginnerFaq, breadcrumbs("/guide/breeding-basics/", "Breeding for Beginners")) })],
  ["/guide/breeding-formula/", document({ path:"/guide/breeding-formula/", title:"Palworld Breeding Formula – Power, Rounding & Exceptions", description:"Understand why breeding power, rounding and special combinations require versioned source data.", active:"guide", body:prosePage("How the Palworld Breeding Formula Works","The production formula and examples remain blocked until the launch dataset and source revision are verified.",`<div class="notice">Data validation required: this development build does not publish an unverified normal breeding formula.</div><h2>The normal breeding calculation</h2><p>The implementation will be enabled only from reviewed source evidence.</p><h2>Special combinations override the formula</h2><p>Validated special pairs are represented explicitly in the Data Contract.</p><h2>Why two calculators can disagree</h2><p>They may use different game versions, source revisions, exceptions, or rounding rules.</p>`), schema:graph(article("How the Palworld Breeding Formula Works", "/guide/breeding-formula/"), breadcrumbs("/guide/breeding-formula/", "Breeding Formula")) })],
  ["/data-sources/", document({ path:"/data-sources/", title:"Palworld Breeding Data Sources & Version History", description:"Review the game version, dataset revision, verification state and known gaps behind this calculator.", body:prosePage(
    "Palworld breeding data sources",
    "Check which game version the calculator uses, what changed between source revisions and what the verification covers.",
    `<h2>Check a parent pair in the calculator</h2>
    <p><a href="/#calculator">Open Parents → Child in the breeding calculator</a> to check an egg before you use Cake. When your game version matches the active data and the pair has a supported record, the tool can predict the offspring species. Read the answer below the inputs, then check its game version and verification status before using it in your save.</p>
    <ol class="breeding-steps">
      <li><strong>Match each parent to the roster.</strong> Start with the full name shown on the individual Pal in your Palbox. Enter the English name or Paldeck identifier in <strong>Parent 1</strong> and <strong>Parent 2</strong>. Compare each suggestion with the Pal you actually plan to use. Keep any letters in the Paldeck identifier: they distinguish forms and are not values to round or drop. A base form is not a substitute for a named variant just because the names share a word.</li>
      <li><strong>Run the pair and read the conditions.</strong> Select <strong>Calculate offspring</strong>. Read the species under <strong>Expected offspring</strong>, not just the names still visible in the fields. If you see <strong>Gender-dependent offspring</strong>, compare the label beside each species with the gender of the corresponding Pal in your farm. Moving a name from one field to the other does not change which individual is male or female. The result describes the offspring species, not its passive skills or a hatch probability.</li>
      <li><strong>Check the pair in reverse.</strong> Use the result’s parent-list link when available, or open <a href="/combos/">All Combos</a> and look up the offspring as the target. Expand the list with <strong>Show all</strong> if it appears. Find both exact parent names together on one row, rather than matching one parent on each of two rows. This catches selection mistakes in the same dataset; it is not an independent check of the upstream table.</li>
    </ol>
    <h3>Recover from an incomplete or invalid selection</h3>
    <p>A shared link can supply text for each parent, but decoding the URL is not the same as selecting two valid parents. The homepage reads <code>parentA</code> and <code>parentB</code> in <code>mode=parents</code> and resolves the values against the active roster. A missing, repeated or unknown parent value can make the shared selection invalid. Use the full identifiers from the suggestions rather than guessing what an incomplete link meant. Once a link fills the fields, you can replace either selection; you are not locked to the original recipe.</p>
    <p>If a calculation reports <strong>No validated result</strong>, read the explanation before trying again. An unrecognized name calls for a spelling or variant check. A Pal marked unbreedable calls for a different parent, not a different spelling. If the selections are right but no record is available, do not estimate the child or carry over the answer for another pair. A valid roster entry by itself does not establish a valid recipe.</p>
    <p>If you delete a required value, the browser can stop submission before the calculator checks the pair. Treat any earlier offspring still on screen as stale. To start with an empty result, reopen the <a href="/#calculator">clean calculator link</a> without parent parameters, select both exact forms and submit again. Use only the newly returned result. If you genuinely know just one parent, use the <a href="/combos/?mode=one-parent">one-parent lookup</a> to find recorded partners instead of filling the second slot with a guess.</p>
    <h2>Which game version does this calculator use?</h2>
    <p><strong>Game version</strong> under Active dataset identifies the Palworld release the records describe. In the approved production dataset that value is <strong>1.0</strong>. Compare it with the version you actually play, not the date you found the recipe. If a later patch has no matching verification record, its applicability is unknown: the site can still return a prediction from its own data, but that does not confirm the same pairing on your patch.</p>
    <p><strong>Dataset</strong> identifies the normalized records used by this site. <strong>Source revision</strong> identifies the upstream material behind them. For the October 2026 refresh, <strong>PalCalc v1.22.0</strong> names a source edition, not a Palworld update. <strong>Generated</strong> says when the dataset was produced; it is not a patch date or a date when each pair was checked. Two datasets can have the same game version while differing in names, aliases or corrections.</p>
    <p><strong>Verification</strong> describes the evidence behind the data. When recording a lookup, copy the game version and verification wording actually shown with that result. A single-child result can show a verification label on the rule line as well as the dataset-wide label in the metadata below it. Keep those labels distinct. Neither is evidence that someone hatched that exact egg in-game or that the pair was verified on a later patch.</p>
    <h2>What the 44,851-pair check confirmed</h2>
    <p>The production refresh used the <a href="https://github.com/tylercamp/palcalc/blob/8566b9addf72e62bc424c59293afd97eacb038ec/PalCalc.Model/breeding.json">PalCalc v1.22.0 breeding table</a> for pairing records and the <a href="https://github.com/tylercamp/palcalc/blob/8566b9addf72e62bc424c59293afd97eacb038ec/PalCalc.Model/db.json">roster from the same pinned edition</a> for Pal identities. To audit a recorded pairing, use the roster to identify the exact forms, then check both parent identities and their gender assignments together in the breeding table. Read the offspring from that record. This is a categorical lookup: Paldeck identifiers are labels, not quantities, and the recorded offspring is not the output of a breeding-power calculation performed by this lookup.</p>
    <p>The October review compared <a href="https://github.com/tylercamp/palcalc/compare/v1.17.6...v1.22.0">PalCalc v1.17.6 and v1.22.0</a> after accounting for row order. The 44,851 figure counts combination records, not individual Pals, eggs hatched, or in-game tests. No combination records were added or removed and no combination fields changed. This establishes agreement between those two upstream editions, not coverage of future patches.</p>
    <h2>Why a name or parent pairing may look different</h2>
    <p>One recorded naming correction is <strong>Snock Lux</strong> to <strong>Snock Terra</strong>. The old display name and the <code>snock-lux</code> slug still resolve to the same roster entry. That is an explicit alias, not a rule that similar suffixes are interchangeable. If a guide gives a different child, first compare the exact parent identities and any gender labels, then compare the recorded versions. If the discrepancy only appears in the Chain Planner, check the direct result: the planner skips gender-specific combinations.</p>
    <p>If you still find a mismatch, <a href="/contact/">report the pairing</a> with both full parent names, any applicable gender labels, what you expected, and what the calculator showed. Include your game version and the result’s dataset and verification labels. Those details help distinguish a renamed Pal, a different patch and a possible record error without guessing from the child’s name alone.</p>
    <h2>Source revisions and verification history</h2>
    <h3>Active dataset</h3>
    <ul><li>Game version: <code>${escapeHtml(dataset.manifest.gameVersion)}</code></li><li>Dataset: <code>${escapeHtml(dataset.manifest.datasetVersion)}</code></li><li>Generated: <code>${escapeHtml(new Date(dataset.manifest.generatedAt).toISOString())}</code></li><li>Source revision: <code>${escapeHtml(dataset.manifest.sourceRevision)}</code></li><li>Verification: <code>${escapeHtml(dataset.manifest.verificationStatus)}</code></li></ul>
    <h3>Known gaps</h3>
    <ul>${dataset.knownGaps.map((gap) => `<li>${escapeHtml(gap)}</li>`).join("")}</ul>
    <h3>Upstream review log</h3>
    <ul><li><strong>2026-10-04:</strong> republished the production dataset from PalCalc v1.22.0 (released 2026-09-18) following the table comparison, with the Snock Terra name correction and compatibility aliases.</li><li><strong>2026-07-18:</strong> initial production dataset normalized from PalCalc v1.17.6, cross-checked against Palworld Tools and PalDB, and accepted for publication under the documented fan-tool scope.</li></ul>
    <h3>Source and verification policy</h3>
    <p>The pinned <a href="https://github.com/tylercamp/palcalc">PalCalc</a> files are the upstream input. <a href="https://www.palworld.tools/breeding">Palworld Tools</a> served as a separate check on roster values and comparable unique combinations. Selected <a href="https://paldb.cc/en/">PalDB</a> records provided a further check on roster facts such as internal codes and ranks. The scope matters: agreement on a roster entry alone does not independently verify every pair that uses it.</p>
    <p>Production data requires a ledger covering provenance, rights basis, checksums, transformation, review status and known limitations. Source links identify evidence; they do not imply affiliation or transfer third-party publication rights. We do not copy third-party page design, explanatory text, images or media assets.</p>`) })],
  ["/about/", document({ path:"/about/", title:"About Palworld Breeding Combos", description:"About the independent Palworld Breeding Combos calculator.", body:prosePage("About This Tool","An independent, unofficial fan-made calculator built to make versioned breeding data easier to use.",`<h2>What this site does</h2><p>It connects parent, target and owned-Pals workflows with visible data-version metadata.</p><h2>What this site is not</h2><p>It is not official and does not imply endorsement by Pocketpair.</p><h2>Contact</h2><p>Email <a href="mailto:contact@palworldbreedingcombos.com">contact@palworldbreedingcombos.com</a>. This public address is handled through an email-routing service.</p>`) })],
  ["/contact/", document({ path:"/contact/", title:"Contact – Palworld Breeding Combos", description:"Contact Palworld Breeding Combos about data corrections, privacy, legal matters or site feedback.", body:prosePage("Contact","Send data corrections, privacy or legal requests, and general site feedback through our public domain address.",`<h2>Email</h2><p><a href="mailto:contact@palworldbreedingcombos.com">contact@palworldbreedingcombos.com</a></p><p>Please include the affected page, Pal names and displayed dataset version when reporting a data issue. The public address may be processed by our email-routing provider before delivery to the operator.</p><h2>Response boundary</h2><p>This is an independently operated fan tool. We cannot provide official Pocketpair support or help with game-account issues.</p>`) })],
  ["/privacy/", document({ path:"/privacy/", title:"Privacy Policy – Palworld Breeding Combos", description:"Privacy information for Palworld Breeding Combos.", body:prosePage("Privacy Policy","Effective July 18, 2026. This policy describes the current MVP behavior.",`<h2>Information stored on your device</h2><p>The Chain Planner may store your selected owned-Pals list in browser localStorage. The MVP does not upload that list to our servers. Use <strong>Clear selection</strong> in the Chain Planner, or clear this site's browser storage, to delete it.</p><h2>Hosting and security logs</h2><p>When deployed, the hosting provider may process standard request, security and diagnostic information according to its service policies.</p><h2>Analytics</h2><p>On the production site when measurement is enabled, we use Google Analytics 4 and Plausible to measure visits and calculator interactions, Google Tag Manager to manage tags, Microsoft Clarity to understand page interactions through heatmaps and session recordings, and Cloudflare Web Analytics to measure visits and page performance.</p><p>These providers may process page addresses, interaction and device information, and use cookies or similar browser storage. Campaign parameters may be kept in sessionStorage for attribution during your browser session. You can manage cookies and site storage through your browser settings.</p><h2>Accounts, uploads and payments</h2><p>The MVP has no user accounts, save-file uploads or payment collection.</p><h2>Privacy contact</h2><p>Send privacy requests to <a href="mailto:contact@palworldbreedingcombos.com">contact@palworldbreedingcombos.com</a>. The private delivery mailbox is not published on this site.</p>`) })],
  ["/terms/", document({ path:"/terms/", title:"Terms of Use – Palworld Breeding Combos", description:"Terms for using Palworld Breeding Combos.", body:prosePage("Terms of Use","Effective July 18, 2026. Palworld Breeding Combos is an individually operated project based in Indonesia.",`<h2>Operator</h2><p>This site is operated under the public name <strong>Palworld Breeding Combos</strong> as an individual-operated project based in Indonesia. Contact the operator at <a href="mailto:contact@palworldbreedingcombos.com">contact@palworldbreedingcombos.com</a>.</p><h2>Permitted use</h2><p>You may use the site for personal informational and gameplay-planning purposes without attempting to disrupt or misuse the service.</p><h2>Data and service changes</h2><p>Game data, calculator behavior and availability may change as versions and source evidence change.</p><h2>No warranty</h2><p>Results are provided for informational use. Check the displayed dataset version and verification status before relying on them.</p><h2>Governing law</h2><p>These terms are governed by the laws of the Republic of Indonesia, without limiting any mandatory consumer protections that apply. Disputes are subject to the courts of competent jurisdiction in Indonesia.</p>`) })],
  ["/disclaimer/", document({ path:"/disclaimer/", title:"Disclaimer – Palworld Breeding Combos", description:"Unofficial fan-tool and accuracy disclaimer.", body:prosePage("Unofficial Fan Tool Disclaimer","This is an independent, unofficial fan-made tool.",`<h2>No affiliation</h2><p>This site is not affiliated with, endorsed by, or sponsored by Pocketpair. Palworld and related names belong to their respective owners.</p><h2>Accuracy boundary</h2><p>Results are tied to the game version, dataset revision and verification status displayed by the site. No result is guaranteed.</p><h2>Assets and sources</h2><p>The MVP uses original interface graphics and requires source/rights evidence for production datasets and any future media assets.</p><h2>Fan-content boundary</h2><p>Pocketpair's <a href="https://www.pocketpair.jp/en/guidelines-derivativework-en/">Guidelines for Derivative Works</a> prohibit highly commercial or profit-oriented use and content that could be mistaken for official products. This MVP therefore launches without ads, payment, affiliate monetization or official game artwork; any monetization or asset expansion requires a new review.</p>`) })]
];

function recipeChecksPage(copy, evidence) {
  const { manifest, approval, sources, recipes, rankSample } = evidence;
  const { ordinary, special } = recipes;
  const { inputs, links } = copy;
  const e = escapeHtml;
  const requiredCopy = [copy.title, copy.description, copy.introduction, copy.versionNote,
    inputs.parentA, inputs.parentB, inputs.help, inputs.decoded, inputs.powerUnit,
    ...["ordinary", "special"].flatMap((kind) => {
      const check = copy.checks[kind];
      return [check.heading, check.explanation, check.action];
    })];
  if (copy.path !== checksPath || links.calculator !== "/#calculator"
    || links.basics !== "/guide/breeding-basics/" || links.sources !== "/data-sources/"
    || !Array.isArray(copy.mismatch) || copy.mismatch.length < 3
    || ![...requiredCopy, ...copy.mismatch].every((value) => typeof value === "string" && value.trim())) {
    throw new Error(`BREEDING_1_0_RELEASE_BLOCKED: incomplete editorial copy or invalid route for ${checksPath}`);
  }
  const citation = (source, label) => `<a href="${e(source.url)}">${e(label)}</a>`;
  const label = (recipe) => `${recipe.requiredInputs.parentA.name} + ${recipe.requiredInputs.parentB.name} → ${recipe.lookup.child.name}`;
  const cards = ["ordinary", "special"].map((kind) => {
    const recipe = recipes[kind];
    const { parentA, parentB } = recipe.requiredInputs;
    const { child } = recipe.lookup;
    // Compare the evidence URL with the same HTML query encoder used by the
    // existing guides. Never regenerate a link for a mismatched observation.
    if (recipe.kind !== kind || recipe.expected.id !== child.id
      || recipe.lookup.verificationStatus !== "verified" || recipe.decoded.unit !== inputs.powerUnit
      || e(recipe.href) !== parentsUrl(parentA, parentB)
      || recipe.calculation.method !== "verified-pair-lookup"
      || !Number.isSafeInteger(recipe.calculation.firstPairCount)
      || (kind === "ordinary" ? recipe.calculation.firstPairCount <= 1
        : recipe.calculation.firstPairCount !== 1 || !copy.evidence.special.targetNames.includes(child.name))) {
      throw new Error(`BREEDING_1_0_RELEASE_BLOCKED: ${kind} result or calculator URL does not match the evidence`);
    }
    return `<section class="recipe-card" data-recipe="${kind}" aria-labelledby="${kind}-recipe">
      <h2 id="${kind}-recipe">${kind === "ordinary" ? "Ordinary pair" : "Special combination"}</h2>
      <p class="recipe-outcome">${e(parentA.name)} + ${e(parentB.name)} → <strong>${e(child.name)}</strong></p>
      <dl class="recipe-identities">
        <div><dt>${e(inputs.parentA)}</dt><dd>${e(parentA.name)} · #${e(parentA.paldexNo)}</dd></div>
        <div><dt>${e(inputs.parentB)}</dt><dd>${e(parentB.name)} · #${e(parentB.paldexNo)}</dd></div>
        <div><dt>Expected offspring</dt><dd>${e(child.name)} · #${e(child.paldexNo)}</dd></div>
      </dl>
      <a class="button primary recipe-open" data-recipe-forward="${kind}" href="${e(recipe.href)}">${e(copy.checks[kind].action)} →</a>
    </section>`;
  }).join("");

  const { parentA, parentB } = ordinary.requiredInputs;
  const powers = ordinary.decoded;
  const calculation = ordinary.calculation;
  const firstPairCount = (recipe) => `${recipe.calculation.firstPairCount.toLocaleString("en-US")} distinct parent ${recipe.calculation.firstPairCount === 1 ? "pair" : "pairs"}`;
  const specialParents = `${special.requiredInputs.parentA.name} + ${special.requiredInputs.parentB.name}`;
  if (![powers.parentAPower, powers.parentBPower, powers.childPower, calculation.mean, calculation.distance].every((value) => Number.isSafeInteger(value) && value >= 0)
    || calculation.unit !== inputs.powerUnit || calculation.mean !== (powers.parentAPower + powers.parentBPower) / 2
    || calculation.distance !== Math.abs(powers.childPower - calculation.mean)) {
    throw new Error("BREEDING_1_0_RELEASE_BLOCKED: incomplete or inconsistent breeding-power comparison");
  }
  const body = prosePage(copy.title, copy.introduction,
    `<div class="recipe-checks">
      <p class="recipe-edition">Palworld ${e(manifest.gameVersion)} · PalCalc ${e(approval.release)} · <a href="#recipe-sources">Check the source tables</a></p>
      <div class="recipe-grid">${cards}</div>
      <h2>What do I enter in the calculator?</h2>
      <p><strong>Required inputs:</strong> ${e(inputs.help)} Use the English name or Paldeck identifier for each parent in <a href="${e(links.calculator)}">Parents → Child on the homepage</a>. Both recipes need one male and one female in the Breeding Farm, but neither record assigns a particular gender to either species.</p>
      <p><strong>Decoded values:</strong> ${e(inputs.decoded)} The offspring is the result of the lookup, not a third input.</p>
      <p>Open either pair above and compare <strong>Expected offspring</strong> with the name after the arrow. Use <strong>Copy share link</strong> to save that selection. To check another pair, replace the parents and select <strong>Calculate offspring</strong>.</p>

      <h2>${e(copy.checks.ordinary.heading)}</h2>
      <p>${e(copy.checks.ordinary.explanation)}</p>
      <p>Read <code>BreedingPower</code> in the ${citation(sources.roster, "PalCalc v1.22.0 Pals table")}. The roster gives ${e(parentA.name)} <strong>${e(powers.parentAPower)}</strong> and ${e(parentB.name)} <strong>${e(powers.parentBPower)}</strong> ${e(powers.unit)}.</p>
      <div class="recipe-working">
        <p><strong>Mean breeding power</strong></p>
        <p class="recipe-equation">(${e(powers.parentAPower)} + ${e(powers.parentBPower)}) ÷ 2 = ${e(calculation.mean)} ${e(calculation.unit)}</p>
        <p>${e(ordinary.lookup.child.name)} has ${e(powers.childPower)} ${e(powers.unit)}. Its distance from the mean is ${e(calculation.distance)} ${e(calculation.unit)}.</p>
      </div>
      <p>The ${citation(sources.pairings, "PalCalc v1.22.0 Breeding table")} records <strong>${e(label(ordinary))}</strong>. The mean is a check on the roster values, not a prediction of the child. It does not tell you which species are eligible or how the game breaks ties.</p>
      <p>The separate ${citation(rankSample, "Palworld Tools sample")} <code>${e(rankSample.sourceId)}</code> confirms the two parent powers only. You can check the arithmetic in reverse: ${e(calculation.mean)} × 2 = ${e(powers.parentAPower + powers.parentBPower)} ${e(powers.unit)}.</p>

      <h2>${e(copy.checks.special.heading)}</h2>
      <p>To hatch your first <strong>${e(special.lookup.child.name)}</strong>, use <strong>${e(specialParents)}</strong>.</p>
      <p>${e(copy.checks.special.explanation)}</p>
      <p>Look up <strong>${e(specialParents)}</strong> in the ${citation(sources.pairings, "PalCalc v1.22.0 Breeding table")}. Read the child from that exact row rather than choosing a species by its average power.</p>
      <div class="recipe-working">
        <p class="recipe-equation">${e(label(special))}</p>
        <p>Both gender fields are <code>WILDCARD</code>. Either species can be the male, provided the other is female.</p>
      </div>
      <h3>How many pairs can give you your first egg?</h3>
      <p>For a first ${e(ordinary.lookup.child.name)}, the table lists <strong>${e(firstPairCount(ordinary))}</strong>. For a first ${e(special.lookup.child.name)}, it lists <strong>${e(firstPairCount(special))}</strong>.</p>
      <p>These counts include different-species pairs that do not already need the offspring as a parent. Reversing the parents does not add another pair. To repeat the check, choose <strong>Target → Parents</strong>, enter the offspring and expand the full list. Match both parents on one row and check any gender labels.</p>
      <p>The combined table confirms the exact offspring. It does not identify every exception or establish a priority rule for unlisted pairs. Do not use the power calculation above to fill a gap in the table.</p>

      <h2 id="recipe-sources">Which version and tables are these checks based on?</h2>
      <p>${e(copy.versionNote)}</p>
      <p>Both checks use <strong>PalCalc ${e(approval.release)}</strong>, commit <code>${e(approval.commit)}</code>, for Palworld ${e(manifest.gameVersion)}.</p>
      <ul>
        <li>${citation(sources.roster, `${sources.roster.path} — ${sources.roster.table} table`)}: match the name, Paldeck number and variant, then read <code>InternalName</code> and <code>BreedingPower</code>.</li>
        <li>${citation(sources.pairings, `${sources.pairings.path} — ${sources.pairings.table} table`)}: find both internal parent names and their gender fields on the same record. Match <code>ChildInternalName</code> back to the roster. This table confirms the recorded child, not whether the pair is an exception.</li>
      </ul>
      <dl class="recipe-versions">
        <div><dt>Game version</dt><dd>Palworld ${e(manifest.gameVersion)}</dd></div>
        <div><dt>Dataset</dt><dd><code>${e(manifest.datasetVersion)}</code></dd></div>
        <div><dt>Generated</dt><dd>${e(new Date(manifest.generatedAt).toISOString().slice(0, 10))}</dd></div>
        <div><dt>Verification</dt><dd>${e(manifest.verificationStatus)}</dd></div>
      </dl>
      <details><summary>Source revision and checksums</summary><p><code>${e(manifest.sourceRevision)}</code></p></details>
      <p>Both examples were checked against the approved records in the calculator’s dataset in both directions. The reverse lookup uses the same data, not a second source. These checks are not reports of eggs hatched in-game. See <a href="${e(links.sources)}">Data Sources and Version History</a> for the review scope and known gaps.</p>

      <h2>What if your egg or another calculator gives a different result?</h2>
      <ol class="breeding-steps">${copy.mismatch.map((step) => `<li>${e(step)}</li>`).join("")}</ol>
      <p>Record the exact parents and the species that hatched in your game. Compare them with the source row for the same versions. If the records disagree, <a href="/contact/">report the pair and both results</a> with your game version and the calculator’s dataset label. A mismatch alone does not show which patch changed a recipe.</p>
      <p>New to eggs and Cake? Start with <a href="${e(links.basics)}">breeding basics for beginners</a>, or follow the <a href="/how-to-use/">calculator walkthrough</a> to check a result in both directions.</p>
    </div>`);
  const list = { "@type":"ItemList", "name":"Palworld 1.0 breeding recipe checks",
    "itemListElement":[ordinary, special].map((recipe, index) => ({
      "@type":"ListItem", "position":index + 1, "name":label(recipe)
    })) };
  return document({
    path: checksPath, title: copy.title, description: copy.description, active: "guide", body,
    schema: graph(article(copy.title, checksPath), breadcrumbs(checksPath, "1.0 Breeding Recipe Checks"), list)
  });
}

if (publishChecks) {
  const copy = JSON.parse(await readFile(join(root, "content/breeding-1-0-checks.json"), "utf8"));
  pages.push([checksPath, recipeChecksPage(copy, checksEvidence)]);
}

// This is a reviewed, single-topic editorial page, not bulk roster-page generation.
// Never publish fixture or partially verified candidate pairings as guide content.
if (anubis) {
  const list = { "@type":"ItemList", "name":"Anubis parent combinations",
    "itemListElement":anubis.recipes.map(([a, b], index) => ({
      "@type":"ListItem", "position":index + 1, "name":`${a.name} + ${b.name} → Anubis`
    })) };
  pages.push([anubisPath, document({
    path: anubisPath, active: "guide", title: `${anubisHeading} – 3 Parent Combos`,
    description: "Compare three Anubis breeding recipes in Palworld 1.0. Match the Pals you own, check exact variants and genders, and open each pair in the calculator.",
    body: anubisBody(anubis),
    schema: graph(article(anubisHeading, anubisPath), breadcrumbs(anubisPath, "Anubis Breeding Guide"), list)
  })]);
}

for (const [path, html] of pages) {
  const file = path === "/" ? join(out, "index.html") : join(out, path.slice(1), "index.html");
  await mkdir(dirname(file), { recursive: true });
  const pageHtml = path === "/guide/breeding-formula/"
    ? html.replace('name="robots" content="index,follow"', 'name="robots" content="noindex,nofollow"')
    : html;
  const sourceSafeHtml = pageHtml.replaceAll(
    escapeHtml(dataset.manifest.sourceRevision),
    `<!--email_off-->${escapeHtml(dataset.manifest.sourceRevision)}<!--/email_off-->`
  );
  const emailSafeHtml = sourceSafeHtml.replaceAll(
    '<a href="mailto:contact@palworldbreedingcombos.com">contact@palworldbreedingcombos.com</a>',
    '<!--email_off--><a href="mailto:contact@palworldbreedingcombos.com">contact@palworldbreedingcombos.com</a><!--/email_off-->'
  );
  await writeFile(file, emailSafeHtml);
}

const sitemapPaths = noindex ? [] : pages.map(([path]) => path).filter((path) => path !== "/guide/breeding-formula/");
await writeFile(join(out, "sitemap.xml"), `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${sitemapPaths.map((path) => `<url><loc>${origin}${path}</loc></url>`).join("")}</urlset>`);
await writeFile(join(out, "robots.txt"), noindex ? "User-agent: *\nDisallow: /\n" : `User-agent: *\nAllow: /\nSitemap: ${origin}/sitemap.xml\n`);
await writeFile(join(out, "_redirects"), "# Host-level www to apex redirect is managed in Cloudflare Bulk Redirects.\n# Pages _redirects does not support domain-level matching.\n");
await writeFile(join(out, "favicon.svg"), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="#07110f"/><path d="M32 16c-8 0-13 10-13 20 0 9 5 14 13 14s13-5 13-14c0-10-5-20-13-20Z" fill="none" stroke="#f3b849" stroke-width="4"/><circle cx="13" cy="13" r="5" fill="none" stroke="#b7c9a4" stroke-width="3"/><circle cx="51" cy="13" r="5" fill="none" stroke="#b7c9a4" stroke-width="3"/><path d="m17 16 8 8m22-8-8 8" stroke="#b7c9a4" stroke-width="3"/></svg>`);
const productionCspHeader = productionMode
  ? `\n/*\n  Content-Security-Policy: ${productionCspPolicy}\n`
  : "";
await writeFile(join(out, "_headers"), `/assets/*\n  Cache-Control: public, max-age=0, must-revalidate\n\n/*.html\n  X-Content-Type-Options: nosniff\n  Referrer-Policy: strict-origin-when-cross-origin\n  Permissions-Policy: camera=(), microphone=(), geolocation=()\n${productionCspHeader}`);
await writeFile(join(out, "404.html"), document({ path:"/404/", title:"Page Not Found – Palworld Breeding Combos", description:"The requested page was not found.", indexable:false, canonicalize:false, includeSchema:false, body:prosePage("Page not found","This route is not available.",`<p><a href="/">Return to the breeding calculator</a> or browse <a href="/combos/">all combos</a>.</p>`) }));

// Keep the existing routes inspectable on a blocked build, but never report a
// successful production release when the recipe checks could not be published.
if (productionMode && (!publishChecks || sitemapPaths.filter((path) => path === checksPath).length !== 1)) {
  const reasons = checksEvidence?.diagnostics?.length
    ? checksEvidence.diagnostics : ["Expected exactly one verified recipe checks page and sitemap entry."];
  throw new Error([`BREEDING_1_0_RELEASE_BLOCKED: ${checksPath} is not ready for publication.`,
    ...reasons.map((reason) => `- ${reason}`)].join("\n"));
}

console.log(JSON.stringify({ mode: fixtureMode ? "fixture" : candidateMode ? "candidate" : "production", pages: pages.length, output: out }, null, 2));
