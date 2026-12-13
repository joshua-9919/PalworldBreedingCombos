let activeTags = {};

/* production-analytics-start */
import { analyticsTags } from "./site-settings.js";

const productionBuild = false;

function appendAnalyticsScript(src, attributes = {}) {
  const script = document.createElement("script");
  script.async = true;
  script.src = src;
  for (const [name, value] of Object.entries(attributes)) script.setAttribute(name, value);
  document.head.appendChild(script);
}

function loadProductionAnalytics() {
  activeTags = analyticsTags;
  if (window.__pbcProductionAnalyticsLoaded) return;
  window.__pbcProductionAnalyticsLoaded = true;
  if (analyticsTags.ga4) {
    window.dataLayer = window.dataLayer || [];
    window.gtag = function () { window.dataLayer.push(arguments); };
    const gtag = window.gtag;
    gtag("js", new Date());
    gtag("config", analyticsTags.ga4);
    appendAnalyticsScript("https://www.googletagmanager.com/gtag/js?id=" + analyticsTags.ga4);
  }
  if (analyticsTags.clarity) {
    window.clarity = window.clarity || function () { (window.clarity.q = window.clarity.q || []).push(arguments); };
    appendAnalyticsScript("https://www.clarity.ms/tag/" + analyticsTags.clarity);
  }
  if (analyticsTags.gtm) {
    window.dataLayer = window.dataLayer || [];
    window.dataLayer.push({ "gtm.start": Date.now(), event: "gtm.js" });
    appendAnalyticsScript("https://www.googletagmanager.com/gtm.js?id=" + analyticsTags.gtm);
  }
  if (analyticsTags.cloudflare) {
    const token = analyticsTags.cloudflare;
    appendAnalyticsScript("https://static.cloudflareinsights.com/beacon.min.js", {
      "data-cf-beacon": JSON.stringify({ token })
    });
  }
  if (analyticsTags.plausible?.src && analyticsTags.plausible.domain) {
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
  loadProductionAnalytics();
}
/* production-analytics-end */

const UTM_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"];
const storageKey = "pbc-utm-context";

function readUtmContext() {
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

const context = readUtmContext();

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
