let activeTags = {};
let context = {};

/* production-analytics-start */
import { analyticsTags } from "./site-settings.js";

const productionBuild = false;

function hasAnalyticsScript(src) {
  if (!document.scripts?.length) return false;
  const expected = new URL(src, document.baseURI);
  return Array.from(document.scripts).some((script) => {
    if (!script.src) return false;
    const existing = new URL(script.src, document.baseURI);
    return existing.origin === expected.origin && existing.pathname === expected.pathname
      && [...expected.searchParams].every(([key, value]) => existing.searchParams.get(key) === value);
  });
}

function appendAnalyticsScript(src, attributes = {}) {
  const script = document.createElement("script");
  script.async = true;
  script.src = src;
  for (const [name, value] of Object.entries(attributes)) script.setAttribute(name, value);
  document.head.appendChild(script);
}

function loadProductionAnalytics() {
  const privacy = window.runtimePrivacy?.analytics;
  const consent = window.__pbcAnalyticsConsent;
  if (privacy === "none" || consent === false || (privacy === "session" && consent !== true)
    || window.navigator?.globalPrivacyControl === true || window.navigator?.doNotTrack === "1"
    || window.doNotTrack === "1") {
    activeTags = {};
    context = {};
    return;
  }

  // The local static settings are available without a settings API or database request.
  activeTags = analyticsTags;
  if (analyticsTags.ga4 && window[`ga-disable-${analyticsTags.ga4}`] === true) {
    activeTags = { ...analyticsTags, ga4: false };
  }
  if (!Object.values(activeTags).some(Boolean)) return;
  context = readUtmContext();
  if (window.__pbcProductionAnalyticsLoaded) return;
  window.__pbcProductionAnalyticsLoaded = true;
  if (activeTags.ga4) {
    const src = "https://www.googletagmanager.com/gtag/js?id=" + analyticsTags.ga4;
    const loaded = hasAnalyticsScript(src);
    window.dataLayer = window.dataLayer || [];
    const configured = window.dataLayer.some((entry) => entry?.[0] === "config" && entry[1] === analyticsTags.ga4)
      || (loaded && typeof window.gtag === "function");
    window.gtag = window.gtag || function () { window.dataLayer.push(arguments); };
    const gtag = window.gtag;
    if (!configured) {
      if (!window.dataLayer.some((entry) => entry?.[0] === "js")) gtag("js", new Date());
      gtag("config", analyticsTags.ga4);
    }
    if (!loaded) appendAnalyticsScript(src);
  }
  if (analyticsTags.clarity) {
    const src = "https://www.clarity.ms/tag/" + analyticsTags.clarity;
    window.clarity = window.clarity || function () { (window.clarity.q = window.clarity.q || []).push(arguments); };
    if (!hasAnalyticsScript(src)) appendAnalyticsScript(src);
  }
  if (analyticsTags.gtm) {
    const src = "https://www.googletagmanager.com/gtm.js?id=" + analyticsTags.gtm;
    if (!hasAnalyticsScript(src)) {
      window.dataLayer = window.dataLayer || [];
      if (!window.dataLayer.some((entry) => entry?.event === "gtm.js")) {
        window.dataLayer.push({ "gtm.start": Date.now(), event: "gtm.js" });
      }
      appendAnalyticsScript(src);
    }
  }
  if (analyticsTags.cloudflare) {
    const src = "https://static.cloudflareinsights.com/beacon.min.js";
    const token = analyticsTags.cloudflare;
    if (!hasAnalyticsScript(src)) {
      appendAnalyticsScript(src, { "data-cf-beacon": JSON.stringify({ token }) });
    }
  }
  if (analyticsTags.plausible?.src && analyticsTags.plausible.domain && !hasAnalyticsScript(analyticsTags.plausible.src)) {
    window.plausible = window.plausible || function () {
      (window.plausible.q = window.plausible.q || []).push(arguments);
    };
    window.plausible.init = window.plausible.init || function (options) {
      window.plausible.o = options || {};
    };
    window.plausible.init();
    appendAnalyticsScript(analyticsTags.plausible.src, {
      "data-domain": analyticsTags.plausible.domain
    });
  }
}

if (productionBuild && document.documentElement.dataset.build === "production") {
  window.addEventListener?.("shipsite:analytics-consent", ({ detail }) => {
    if (typeof detail !== "boolean") return;
    window.__pbcAnalyticsConsent = detail;
    loadProductionAnalytics();
  });
  loadProductionAnalytics();
}
/* production-analytics-end */

function readUtmContext() {
  const UTM_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"];
  const storageKey = "pbc-utm-context";
  const fromUrl = Object.fromEntries(UTM_KEYS
    .filter((key) => new URLSearchParams(location.search).get(key))
    .map((key) => [key, new URLSearchParams(location.search).get(key)]));
  let saved = {};
  try {
    saved = JSON.parse(sessionStorage.getItem(storageKey) || "{}");
  } catch {
    saved = {};
  }
  const context = { ...saved, ...fromUrl };
  if (Object.keys(fromUrl).length) {
    try { sessionStorage.setItem(storageKey, JSON.stringify(context)); } catch { /* storage is optional */ }
  }
  return context;
}

window.pbcTrack = (name, props = {}) => {
  const eventProps = Object.fromEntries(Object.entries({ ...context, ...props })
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .slice(0, 12));
  if (activeTags.ga4 && typeof window.gtag === "function") window.gtag("event", name, eventProps);
  if (activeTags.clarity && typeof window.clarity === "function") {
    window.clarity("event", name);
    window.clarity("set", "funnel_step", name);
  }
  if (activeTags.plausible?.src && activeTags.plausible.domain && typeof window.plausible === "function") {
    window.plausible(name, { props: eventProps });
  }
};

if (!window.__pbcClickTrackingInstalled) {
  window.__pbcClickTrackingInstalled = true;
  document.addEventListener("click", (event) => {
    const link = event.target.closest("a[href]");
    if (!link) return;
    const url = new URL(link.href, location.href);
    if (url.origin === location.origin || !/^https?:$/.test(url.protocol)) return;
    window.pbcTrack("outbound-click", { host: url.host, path: url.pathname });
  });

  document.addEventListener("click", (event) => {
    if (!event.target.closest("[data-share-result]")) return;
    window.pbcTrack("share", { path: location.pathname, mode: new URLSearchParams(location.search).get("mode") || "default" });
  });
}
