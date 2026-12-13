import { readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { analyticsTags } from "../src/site-settings.js";

const root = resolve(process.argv[2] || "dist");
const errors = [];
const readRoute = async (route) => {
  const path = join(root, route, "index.html");
  try { await stat(path); } catch { errors.push(`missing legal route /${route}/`); return ""; }
  return readFile(path, "utf8");
};

const pages = Object.fromEntries(await Promise.all(
  ["privacy", "terms", "disclaimer", "data-sources", "about"].map(async (route) => [route, await readRoute(route)])
));
const home = await readFile(join(root, "index.html"), "utf8");
const app = await readFile(join(root, "assets/app.js"), "utf8");
const analytics = await readFile(join(root, "assets/analytics.js"), "utf8");
const allHtml = [home, ...Object.values(pages)].join("\n");

for (const route of ["privacy", "terms", "disclaimer", "data-sources"]) {
  if (!home.includes(`href="/${route}/"`)) errors.push(`footer missing /${route}/`);
}
if (!allHtml.includes("independent, unofficial")) errors.push("unofficial fan-tool disclosure missing");
if (!pages.disclaimer.includes("not affiliated with, endorsed by, or sponsored by Pocketpair")) errors.push("Pocketpair non-affiliation disclosure missing");
if (!pages.privacy.includes("localStorage") || !pages.privacy.includes("Clear my Palbox")) errors.push("localStorage behavior/deletion instructions missing from Privacy");
for (const [key, provider] of [["ga4", "Google Analytics 4"], ["clarity", "Microsoft Clarity"], ["gtm", "Google Tag Manager"]]) {
  if (analyticsTags[key] && !pages.privacy.includes(provider)) errors.push(`analytics provider not disclosed: ${provider}`);
}
if (!pages["data-sources"].includes("PalCalc") || !pages["data-sources"].includes("Palworld Tools") || !pages["data-sources"].includes("PalDB")) errors.push("candidate and corroboration sources not disclosed");
if (!pages.disclaimer.includes("Guidelines for Derivative Works")) errors.push("official derivative-work guideline boundary missing");

for (const claim of ["100% accurate", "official calculator", "guaranteed accurate", "free forever"]) {
  if (allHtml.toLowerCase().includes(claim)) errors.push(`prohibited claim found: ${claim}`);
}
for (const match of allHtml.matchAll(/<script[^>]+src="([^"]+)"/g)) {
  if (/^(?:https?:)?\/\//i.test(match[1])) errors.push(`external script must use the shared analytics loader: ${match[1]}`);
}
if (!app.includes('localStorage.getItem("pbc-owned-pals")') || !app.includes('localStorage.removeItem("pbc-owned-pals")')) errors.push("owned-Pals local storage lifecycle is incomplete");
for (const eventName of ["calculate", "chain", "share"]) {
  if (!app.includes(`track("${eventName}"`) && !analytics.includes(`window.pbcTrack("${eventName}"`)) errors.push(`analytics event missing: ${eventName}`);
}
if (!analytics.includes('window.pbcTrack("outbound-click"') || !analytics.includes("utm_source")) errors.push("outbound-click or UTM attribution missing");

const productionBuild = home.includes('data-build="production"');
const cspMatch = home.match(/http-equiv="Content-Security-Policy" content="([^"]*)"/);
let headersFile = "";
try { headersFile = await readFile(join(root, "_headers"), "utf8"); } catch { headersFile = ""; }
const headerCsp = headersFile.match(/Content-Security-Policy:\s*(.*)/)?.[1]?.trim() ?? "";
// Inspect the delivered build rather than assuming this process inherited its environment.
const analyticsEnabled = analytics.includes('import { analyticsTags } from "./site-settings.js";');
if (analyticsEnabled && !productionBuild) errors.push("non-production build contains the production analytics loader");
const tags = productionBuild && analyticsEnabled ? analyticsTags : {};
const settingsSource = await readFile(new URL("../src/site-settings.js", import.meta.url), "utf8");
for (const key of ["ga4", "clarity", "gtm"]) {
  const id = analyticsTags[key];
  if (!id) continue;
  if (settingsSource.split(id).length !== 2 || [app, analytics, allHtml].some((source) => source.includes(id))) {
    errors.push(`${key} ID must be stored only once in site settings`);
  }
}
const scriptSrcAllow = new Set(["'self'"]);
const connectSrcAllow = new Set(["'self'"]);
if (tags.ga4 || tags.gtm) {
  scriptSrcAllow.add("https://www.googletagmanager.com");
  connectSrcAllow.add("https://www.googletagmanager.com");
}
if (tags.ga4) {
  connectSrcAllow.add("https://www.google-analytics.com");
  connectSrcAllow.add("https://region1.google-analytics.com");
  connectSrcAllow.add("https://analytics.google.com");
  connectSrcAllow.add("https://region1.analytics.google.com");
}
if (tags.clarity) {
  scriptSrcAllow.add("https://www.clarity.ms");
  scriptSrcAllow.add("https://scripts.clarity.ms");
  connectSrcAllow.add("https://*.clarity.ms");
}
if (tags.cloudflare) {
  scriptSrcAllow.add("https://static.cloudflareinsights.com");
  connectSrcAllow.add("https://cloudflareinsights.com");
}
const plausibleEnabled = Boolean(tags.plausible?.src && tags.plausible.domain);
if (plausibleEnabled) {
  const origin = "https://palworldbreedingcombos.com";
  const provider = new URL(tags.plausible.src, origin);
  if (provider.protocol !== "https:" || !/^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(provider.origin)) {
    errors.push("Plausible requires a valid HTTPS script origin");
  } else if (provider.origin !== origin) {
    scriptSrcAllow.add(provider.origin);
    connectSrcAllow.add(provider.origin);
  }
}
const directiveSources = (policy, name) => {
  const part = policy.split(";").map((item) => item.trim()).find((item) => item === name || item.startsWith(`${name} `));
  return part ? part.split(/\s+/).slice(1) : null;
};
const checkPolicy = (policy, label) => {
  const scriptSources = directiveSources(policy, "script-src");
  const connectSources = directiveSources(policy, "connect-src");
  if (!scriptSources) errors.push(`${label} CSP missing script-src`);
  if (!connectSources) errors.push(`${label} CSP missing connect-src`);
  for (const host of scriptSrcAllow) {
    if (!scriptSources?.includes(host)) errors.push(`${label} CSP script-src missing ${host}`);
  }
  for (const host of connectSrcAllow) {
    if (!connectSources?.includes(host)) errors.push(`${label} CSP connect-src missing ${host}`);
  }
  for (const source of scriptSources || []) {
    if (!scriptSrcAllow.has(source)) errors.push(`${label} CSP script-src widens beyond analytics allowlist: ${source}`);
  }
  for (const source of connectSources || []) {
    if (!connectSrcAllow.has(source)) errors.push(`${label} CSP connect-src widens beyond analytics allowlist: ${source}`);
  }
  for (const directive of policy.split(";").map((item) => item.trim()).filter(Boolean)) {
    const name = directive.split(/\s+/)[0];
    if (name !== "script-src" && name !== "connect-src" && /https?:\/\//.test(directive)) errors.push(`${label} CSP widens beyond analytics allowlist: ${directive}`);
  }
};
if (productionBuild) {
  if (!cspMatch) errors.push("production CSP meta tag missing");
  else checkPolicy(cspMatch[1], "html");
  if (!headerCsp) errors.push("production CSP header missing");
  else checkPolicy(headerCsp, "_headers");
  if (cspMatch && headerCsp && cspMatch[1] !== headerCsp) errors.push("production CSP meta and _headers differ");
} else if (cspMatch || headerCsp) {
  errors.push("non-production build must not emit a production CSP");
}

if (errors.length) {
  console.error("COMPLIANCE_CHECK_FAILED");
  errors.forEach((error) => console.error(`- ${error}`));
  process.exit(1);
}
const approvedExternalScripts = [tags.ga4, tags.clarity, tags.gtm, tags.cloudflare, plausibleEnabled].filter(Boolean).length;
console.log(JSON.stringify({ status: "pass", legalRoutes: 5, approvedExternalScripts, prohibitedClaims: 0 }, null, 2));
