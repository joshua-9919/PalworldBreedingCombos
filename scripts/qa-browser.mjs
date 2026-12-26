import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const [debugOrigin = "http://127.0.0.1:9223", siteOrigin = "http://127.0.0.1:4173", datasetPath = "/tmp/pbc-launch-candidate.json", screenshotPath = "orchestrator/evidence/qa/candidate-mobile.png"] = process.argv.slice(2);
const dataset = JSON.parse(await readFile(resolve(datasetPath), "utf8").catch((error) => {
  throw new Error(`Browser QA requires the matching generated dataset at ${resolve(datasetPath)}: ${error.message}`);
}));
if (typeof WebSocket !== "function") throw new Error("Browser QA requires Node with global WebSocket support for Chrome DevTools");
const pals = new Map(dataset.pals.map((pal) => [pal.id, pal]));
const firstCombo = dataset.combinations?.find((combo) => combo.parentAGender === "WILDCARD" && combo.parentBGender === "WILDCARD"
  && combo.childId !== combo.parentAId && combo.childId !== combo.parentBId
  && [combo.parentAId, combo.parentBId, combo.childId].every((id) => pals.get(id)?.breedable));
if (!firstCombo) throw new Error("Browser QA requires a complete candidate or production dataset with a reachable one-step breeding result");
const failures = [];
const consoleErrors = [];
const networkErrors = [];

const targets = await fetch(`${debugOrigin}/json/list`).then((response) => {
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}).catch((error) => { throw new Error(`Chrome DevTools unavailable at ${debugOrigin}: ${error.message}`); });
const target = targets.find((entry) => entry.type === "page");
if (!target) throw new Error("No Chrome page target found");
const socket = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolveOpen, reject) => {
  socket.addEventListener("open", resolveOpen, { once: true });
  socket.addEventListener("error", reject, { once: true });
});

let sequence = 0;
let ownedKeyRemoved = false;
const pending = new Map();
socket.addEventListener("message", (event) => {
  const message = JSON.parse(event.data);
  if (message.id && pending.has(message.id)) {
    const { resolve: resolveCall, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(new Error(message.error.message)); else resolveCall(message.result);
  }
  if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error") consoleErrors.push(JSON.stringify(message.params.args));
  if (message.method === "Runtime.exceptionThrown") consoleErrors.push(message.params.exceptionDetails.text);
  if (message.method === "Network.loadingFailed" && !message.params.canceled) networkErrors.push(message.params.errorText);
  if (message.method === "DOMStorage.domStorageItemRemoved" && message.params.storageId.isLocalStorage && message.params.key === "pbc-owned-pals") ownedKeyRemoved = true;
});
const call = (method, params = {}) => new Promise((resolveCall, reject) => {
  const id = ++sequence;
  pending.set(id, { resolve: resolveCall, reject });
  socket.send(JSON.stringify({ id, method, params }));
});
const evaluate = async (expression, awaitPromise = false) => {
  const result = await call("Runtime.evaluate", { expression, awaitPromise, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
  return result.result.value;
};
const delay = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
const navigate = async (path) => {
  const navigation = await call("Page.navigate", { url: `${siteOrigin}${path}` });
  if (navigation.errorText) throw new Error(`Cannot load ${siteOrigin}${path}: ${navigation.errorText}`);
  await delay(1200);
};
const check = (condition, label) => { if (!condition) failures.push(label); };

await call("Page.enable");
await call("Runtime.enable");
await call("Network.enable");
await call("DOMStorage.enable");
const anubisPath = "/breeding/anubis/";
const viewports = [
  { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false },
  { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }
];
const parentA = pals.get(firstCombo.parentAId);
const parentB = pals.get(firstCombo.parentBId);
const child = pals.get(firstCombo.childId);
let production;

async function checkSurface(width, route, selectors) {
  const surface = await evaluate(`(() => {
    const selectors = ${JSON.stringify(["main h1", ...selectors])};
    const outside = selectors.filter(selector => {
      const node = document.querySelector(selector);
      if (!node) return true;
      const rect = node.getBoundingClientRect();
      return !rect.width || !rect.height || rect.left < -1 || rect.right > innerWidth + 1;
    });
    return {
      path: location.pathname, width: innerWidth, outside,
      overflow: document.documentElement.scrollWidth > innerWidth,
      tracking: typeof window.pbcTrack === 'function',
      production: document.documentElement.dataset.build === 'production'
    };
  })()`);
  const label = `${width}px ${route}`;
  check(surface.path === route, `${label}: unexpected route ${surface.path}`);
  check(surface.width === width && !surface.overflow, `${label}: viewport mismatch or horizontal overflow`);
  check(!surface.outside.length, `${label}: missing or clipped elements: ${surface.outside.join(", ")}`);
  check(surface.tracking, `${label}: analytics bootstrap missing`);
  check(surface.production === production, `${label}: inconsistent build mode`);
}

let firstAnubisLink;
async function checkAnubisGuide(width) {
  const label = `${width}px Anubis`;
  await navigate(anubisPath);
  await checkSurface(width, anubisPath, [".anubis-recipes", ".anubis-variant", "[data-anubis-forward]", "[data-anubis-reverse]"]);
  const page = await evaluate(`(() => {
    const controls = [...document.querySelectorAll('.anubis-guide .anubis-check')];
    const fits = node => {
      const rect = node.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && rect.left >= -1 && rect.right <= innerWidth + 1 && node.scrollWidth <= node.clientWidth + 1;
    };
    return {
      canonical: document.querySelector('link[rel=canonical]')?.href,
      robots: document.querySelector('meta[name=robots]')?.content,
      interactive: !!document.documentElement.dataset.datasetUrl,
      pairs: [...document.querySelectorAll('[data-anubis-forward]')].map(a => a.getAttribute('href')),
      reverse: document.querySelector('[data-anubis-reverse]')?.getAttribute('href'),
      usable: controls.length === 4 && controls.every(node => fits(node) && node.getBoundingClientRect().height >= 44)
        && [...document.querySelectorAll('.anubis-recipe, .anubis-recipe h3, .anubis-recipe p, .anubis-variant')].every(fits)
    };
  })()`);
  check(page.canonical === 'https://palworldbreedingcombos.com/breeding/anubis/' && page.robots === 'index,follow' && !page.interactive,
    `${label}: static guide metadata`);
  check(page.usable, `${label}: clipped comparison or undersized lookup control`);
  check(page.pairs.length === 3 && !!page.reverse, `${label}: guide lookup links`);
  if (page.pairs.length !== 3 || !page.reverse) return;
  firstAnubisLink ??= page.pairs[0];
  check(firstAnubisLink === page.pairs[0], `${label}: same recipe across viewports`);
  const bySlug = new Map(dataset.pals.map((pal) => [pal.slug, pal]));
  const recipes = page.pairs.map((href) => {
    const params = new URL(href, siteOrigin).searchParams;
    return [bySlug.get(params.get('parentA')), bySlug.get(params.get('parentB'))];
  });
  if (recipes.some((pair) => pair.some((pal) => !pal))) {
    check(false, `${label}: unknown parent slug in guide`);
    return;
  }
  const checkRecipe = async (pair, stage) => {
    const result = await evaluate(`({
      parents: ['parentA', 'parentB'].map(id => document.getElementById(id)?.value),
      child: document.querySelector('[data-result] .result-title')?.textContent,
      version: document.querySelector('[data-result] .result-meta')?.textContent
    })`);
    check(result.child === 'Anubis' && pair.every((pal, index) => result.parents[index] === `${pal.paldexNo} · ${pal.name}`)
      && result.version?.includes(dataset.manifest.datasetVersion), `${label}: ${stage} must restore exact variants and Anubis`);
    await checkSurface(width, '/', ['#parentA', '#parentB', '[data-result] .result-title', '[data-share-result]']);
  };
  let shared;
  for (const [index, href] of page.pairs.entries()) {
    await navigate(href);
    await checkRecipe(recipes[index], `recipe ${index + 1}`);
    if (index !== 0) continue;
    // Exercise the real copy handler and clipboard, not a reconstructed query string.
    await call('Page.bringToFront');
    await call('Browser.grantPermissions', { origin: new URL(siteOrigin).origin, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
    try {
      const copied = await evaluate(`(async () => {
        const button = document.querySelector('[data-result] [data-share-result]');
        if (!button || !navigator.clipboard) return null;
        button.click();
        const feedback = document.querySelector('[data-result] [data-share-feedback]');
        for (let i = 0; i < 40 && !feedback?.textContent; i++) await new Promise(resolve => setTimeout(resolve, 50));
        if (feedback?.textContent !== 'Link copied') return null;
        const value = await navigator.clipboard.readText();
        return value === location.href ? value : null;
      })()`, true);
      check(copied === new URL(href, siteOrigin).href, `${label}: copy share link must preserve the first recipe`);
      if (copied && new URL(copied).origin === new URL(siteOrigin).origin) shared = new URL(copied);
    } finally {
      await call('Browser.resetPermissions');
    }
  }
  await navigate(page.reverse);
  await checkSurface(width, '/', ['[data-target-select]', '[data-target-result]', '[data-target-result] .pair-row']);
  const reverse = await evaluate(`(() => {
    document.querySelector('[data-target-result] [data-show-all-pairs]')?.click();
    return {
      child: document.querySelector('[data-target-result] h3')?.textContent,
      rows: [...document.querySelectorAll('[data-target-result] .pair-row')].map(row =>
        [row.firstElementChild.textContent, row.lastElementChild.textContent].sort())
    };
  })()`);
  check(reverse.child === 'Anubis' && recipes.every((pair) => {
    const names = pair.map((pal) => pal.name).sort();
    return reverse.rows.some(([a, b]) => a === names[0] && b === names[1]);
  }), `${label}: expanded reverse lookup must contain every guide pair`);
  if (shared) {
    await navigate(`${shared.pathname}${shared.search}${shared.hash}`);
    await checkRecipe(recipes[0], 'reopened clipboard URL');
  }
}

for (const viewport of viewports) {
  const { width } = viewport;
  await call("Emulation.setDeviceMetricsOverride", viewport);
  await navigate("/");
  const home = await evaluate(`({
    h1: document.querySelector('main h1')?.textContent,
    banner: document.querySelector('.fixture-banner')?.textContent,
    robots: document.querySelector('meta[name=robots]')?.content,
    production: document.documentElement.dataset.build === 'production',
    faq: document.querySelectorAll('.faq details').length
  })`);
  production ??= home.production;
  check(home.h1 === "Palworld Breeding Calculator 1.0", `${width}px: homepage H1`);
  if (production) {
    check(!home.banner && home.robots === "index,follow", `${width}px: production homepage must be indexable without a preview banner`);
  } else {
    check(home.banner?.includes("Candidate preview"), `${width}px: candidate review banner`);
    check(home.robots === "noindex,nofollow", `${width}px: candidate noindex`);
  }
  check(home.faq === 5, `${width}px: homepage five visible FAQs`);
  await checkSurface(width, "/", ["[data-parents-form]", "#parentA", "#parentB", "main a[href='/palcalc/']"]);

  if (production) {
    check(await evaluate(`!!document.querySelector('main a[href="/breeding/anubis/"]')`), `${width}px: contextual Anubis guide entry`);
    await checkAnubisGuide(width);
  }

  await navigate("/palcalc/");
  await checkSurface(width, "/palcalc/", ["main .prose", "main .prose code", "main .prose a[href='https://github.com/tylercamp/palcalc']", "main .prose a[href='/how-to-use/']", "main .prose a[href='/guide/breeding-basics/']"]);
  const guide = await evaluate(`({
    heading: document.querySelector('main h1')?.textContent,
    canonical: document.querySelector('link[rel=canonical]')?.href,
    interactive: !!document.documentElement.dataset.datasetUrl,
    robots: document.querySelector('meta[name=robots]')?.content
  })`);
  check(/PalCalc/i.test(guide.heading) && !guide.interactive, `${width}px: PalCalc must be a standalone guide`);
  check(guide.canonical === "https://palworldbreedingcombos.com/palcalc/", `${width}px: PalCalc canonical`);
  check(guide.robots === home.robots, `${width}px: PalCalc robots must match build mode`);

  await navigate(`/?mode=parents&parentA=${parentA.slug}&parentB=${parentB.slug}`);
  const parentResult = await evaluate(`({ title:document.querySelector('[data-result] .result-title')?.textContent, generated:document.querySelector('[data-result]')?.textContent.includes('Generated') })`);
  check(parentResult.title === child.name, `${width}px: parents→child expected ${child.name}`);
  check(parentResult.generated, `${width}px: result generated-date metadata`);
  await checkSurface(width, "/", ["[data-result]", "[data-share-result]"]);

  await navigate("/combos/?target=astralym");
  const targetResult = await evaluate(`document.querySelector('[data-target-result]')?.textContent`);
  check(targetResult?.includes("Astralym") && !targetResult.includes("No direct parent pairs"), `${width}px: Astralym target→parents same-species result`);
  await checkSurface(width, "/combos/", ["[data-target-select]", "[data-one-parent]", "[data-target-result]"]);

  await navigate("/chain/");
  await checkSurface(width, "/chain/", ["[data-chain-form]", "#chainTarget", "[data-owned-search]", "[data-add-owned]"]);
  await evaluate(`localStorage.setItem('pbc-owned-pals', ${JSON.stringify(JSON.stringify([firstCombo.parentAId, firstCombo.parentBId]))})`);
  await navigate(`/chain/?target=${child.slug}`);
  await evaluate(`document.querySelector('[data-chain-form]').requestSubmit()`);
  await delay(500);
  const chainResult = await evaluate(`document.querySelector('[data-chain-result]')?.textContent`);
  check(chainResult?.includes(child.name) && chainResult.includes("1 breeding step"), `${width}px: owned Pals→chain direct result`);
  await checkSurface(width, "/chain/", ["[data-chain-result]", "[data-chain-result] .pair-row", "[data-clear-owned]"]);
  ownedKeyRemoved = false;
  await evaluate(`document.querySelector('[data-clear-owned]').click()`);
  const cleared = await evaluate(`({
    stored: localStorage.getItem('pbc-owned-pals'),
    selected: document.querySelectorAll('[name=owned]:checked, [data-remove-owned]').length
  })`);
  // refreshOwned can immediately persist an empty selection after removeItem.
  // Observe the deletion itself as well as the final stored and displayed state.
  check(ownedKeyRemoved && (cleared.stored === null || cleared.stored === "[]") && !cleared.selected, `${width}px: clear owned-Pals localStorage and selection`);
}

await navigate(`/combos/?mode=one-parent&parent=${parentA.slug}`);
const oneParentResult = await evaluate(`({ hidden:document.querySelector('[data-one-result]')?.classList.contains('hidden'), text:document.querySelector('[data-one-result]')?.textContent })`);
check(!oneParentResult.hidden && oneParentResult.text?.includes(parentA.name), "one-parent partner results");

await navigate("/?mode=parents&parentA=not-a-real-pal&parentB=lamball");
const invalidResult = await evaluate(`document.querySelector('[data-result]')?.textContent`);
check(invalidResult?.includes("Invalid shared URL"), "invalid shared parent URL state");

const routeStatuses = await evaluate(`Promise.all(['/','/palcalc/','/chain/','/combos/','/guide/','/how-to-use/','/guide/breeding-basics/','/privacy/','/terms/','/disclaimer/','/data-sources/','/about/','/404.html','/robots.txt','/sitemap.xml'].map(async path => [path,(await fetch(path)).status]))`, true);
for (const [path, status] of routeStatuses) check(status === 200, `${path} HTTP ${status}`);
const sitemap = await evaluate(`fetch('/sitemap.xml').then(r=>r.text())`, true);
if (production) {
  check(sitemap.includes('<loc>https://palworldbreedingcombos.com/palcalc/</loc>'), "production sitemap must include PalCalc");
  check(sitemap.includes('<loc>https://palworldbreedingcombos.com/breeding/anubis/</loc>'), "production sitemap must include Anubis");
  check(await evaluate(`fetch('/breeding/anubis/').then(r => r.status)`, true) === 200, 'Anubis guide HTTP status');
} else check(!sitemap.includes('<url>'), "candidate sitemap must be empty");

await navigate("/chain/");

const screenshot = await call("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
const absoluteScreenshot = resolve(screenshotPath);
await mkdir(dirname(absoluteScreenshot), { recursive: true });
await writeFile(absoluteScreenshot, Buffer.from(screenshot.data, "base64"));

check(consoleErrors.length === 0, `console errors: ${consoleErrors.join("; ")}`);
check(networkErrors.length === 0, `network errors: ${networkErrors.join("; ")}`);
socket.close();

const report = {
  status: failures.length ? "fail" : "pass",
  build: production ? "production" : "candidate",
  viewports: viewports.map(({ width, height }) => `${width}x${height}`),
  responsiveRoutes: ["/", "/palcalc/", "/combos/", "/chain/", ...(production ? [anubisPath] : [])],
  consoleErrors: consoleErrors.length,
  networkErrors: networkErrors.length,
  screenshot: absoluteScreenshot,
  failures
};
console.log(JSON.stringify(report, null, 2));
if (failures.length) process.exit(1);
