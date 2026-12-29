import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import assert from "node:assert/strict";
import { buildBreedingEvidence } from "./breeding-1-0-evidence.mjs";

const [debugOrigin = "http://127.0.0.1:9223", siteOrigin = "http://127.0.0.1:4173", datasetPath = resolve(import.meta.dirname, "../dist/assets/dataset.json"), screenshotPath = "orchestrator/evidence/qa/candidate-mobile.png"] = process.argv.slice(2);
const dataset = JSON.parse(await readFile(resolve(datasetPath), "utf8").catch((error) => {
  throw new Error(`Browser QA requires the matching generated dataset at ${resolve(datasetPath)}: ${error.message}`);
}));
if (typeof WebSocket !== "function") throw new Error("Browser QA requires Node with global WebSocket support for Chrome DevTools");
const pals = new Map(dataset.pals.map((pal) => [pal.id, pal]));
const firstCombo = dataset.combinations?.find((combo) => combo.parentAGender === "WILDCARD" && combo.parentBGender === "WILDCARD"
  && combo.childId !== combo.parentAId && combo.childId !== combo.parentBId
  && [combo.parentAId, combo.parentBId, combo.childId].every((id) => pals.get(id)?.breedable));
if (!firstCombo) throw new Error("Browser QA cannot run: a complete candidate or production dataset with a reachable one-step breeding result is required; fixtures cannot verify recipe links");
const checksPath = "/breeding/1-0-checks/";
const recipeEvidence = buildBreedingEvidence(dataset);
const recipeRuns = [];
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
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  return result.result.value;
};
const delay = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
const waitFor = async (expression, label) => {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try {
      if (await evaluate(expression)) return;
    } catch (error) {
      // A real link click can destroy the old execution context mid-poll.
      if (!/context was destroyed|cannot find context|execution context is not available/i.test(error.message)) throw error;
    }
    await delay(80);
  }
  throw new Error(`Timed out waiting for ${label}`);
};
const atRoute = (path, condition) => `location.href === ${JSON.stringify(new URL(path, siteOrigin).href)} && (${condition})`;
const navigate = async (path, ready) => {
  const navigation = await call("Page.navigate", { url: `${siteOrigin}${path}` });
  if (navigation.errorText) throw new Error(`Cannot load ${siteOrigin}${path}: ${navigation.errorText}`);
  if (ready) await waitFor(atRoute(path, ready), `navigation to ${path}`);
  else await delay(1200);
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

// Use a hit-tested browser click. A reconstructed URL would not catch a
// covered, misdirected or nonfunctional link in the rendered guide.
async function clickControl(selector) {
  const point = await evaluate(`(() => {
    const nodes = document.querySelectorAll(${JSON.stringify(selector)});
    if (nodes.length !== 1) return null;
    const node = nodes[0];
    node.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const rect = node.getBoundingClientRect();
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    if (!rect.width || !rect.height || node.disabled || !node.contains(document.elementFromPoint(x, y))) return null;
    return { x, y };
  })()`);
  assert.ok(point, `missing, duplicated, disabled or covered control ${selector}`);
  for (const type of ["mousePressed", "mouseReleased"]) {
    await call("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
  }
}

async function copyShareLink() {
  await call("Page.bringToFront");
  await call("Browser.grantPermissions", { origin: new URL(siteOrigin).origin, permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] });
  try {
    assert.ok(await evaluate(`!!navigator.clipboard && !document.querySelector('[data-result] [data-share-feedback]')?.textContent`),
      "clipboard unavailable or stale copy feedback");
    await clickControl("[data-result] [data-share-result]");
    await waitFor(`!!document.querySelector('[data-result] [data-share-feedback]')?.textContent`, "copy feedback");
    assert.equal(await evaluate(`document.querySelector('[data-result] [data-share-feedback]').textContent`), "Link copied", "copy handler failed");
    const copied = await evaluate("navigator.clipboard.readText()", true);
    assert.ok(copied === await evaluate("location.href"), "clipboard does not contain the current result URL");
    return copied;
  } finally {
    await call("Browser.resetPermissions");
  }
}

async function scenario(label, run) {
  const before = failures.length;
  try {
    await run();
  } catch (error) {
    failures.push(`${label}: ${error.message}`);
  }
  return failures.length === before;
}

const parentFields = ["parentA", "parentB"];
const parentValues = (recipe) => parentFields.map((field) => {
  const pal = recipe.requiredInputs[field];
  return `${pal.paldexNo} · ${pal.name}`;
});
const resultReady = `!!document.querySelector('[data-result] .result-meta')`;
const guideReady = `document.readyState === 'complete' && !!document.querySelector('main .recipe-checks')`;

async function parentState() {
  return evaluate(`(() => {
    const output = document.querySelector('[data-parents-form] [data-result]');
    const fields = ['parentA', 'parentB'].map(id => document.getElementById(id));
    const visible = node => !!node?.getClientRects().length && getComputedStyle(node).visibility === 'visible';
    return {
      href: location.href, production: document.documentElement.dataset.build === 'production',
      values: fields.map(node => node.value), missing: fields.filter(node => node.validity.valueMissing).map(node => node.id),
      focused: document.activeElement?.id, ready: output.classList.contains('result-ready'),
      headings: [...output.querySelectorAll('h3')].map(node => node.textContent.trim()),
      titles: [...output.querySelectorAll('.result-title')].map(node => node.textContent.trim()),
      visible: visible(output) && visible(output.querySelector('h3')) && fields.every(visible),
      label: output.querySelector('.result-label')?.textContent, text: output.textContent,
      shares: output.querySelectorAll('[data-share-result]').length,
      pairs: output.querySelectorAll('.pair-row, .pair-list').length,
      targets: [...output.querySelectorAll('a')].map(node => node.getAttribute('href')),
      meta: [...output.querySelectorAll('.result-meta b')].map(node => node.textContent)
    };
  })()`);
}

async function expectRecipe(recipe, stage) {
  const state = await parentState();
  const expected = pals.get(recipe.expected.id);
  const m = recipeEvidence.manifest;
  assert.ok(expected && expected.id === recipe.lookup.child.id, `${stage}: independent offspring not in the QA roster`);
  assert.ok(state.production && state.visible && state.ready, `${stage}: no visible production result`);
  assert.equal(state.href, new URL(recipe.href, siteOrigin).href, `${stage}: wrong share parameters or fragment`);
  assert.deepEqual(state.values, parentValues(recipe), `${stage}: wrong selected parent or variant`);
  assert.deepEqual(state.missing, [], `${stage}: missing required input`);
  assert.equal(state.label, "Expected offspring", `${stage}: not a single-child result`);
  assert.deepEqual(state.headings, [expected.name], `${stage}: stale or incorrect offspring heading`);
  assert.deepEqual(state.titles, [expected.name], `${stage}: expected only ${expected.name}`);
  assert.deepEqual(state.targets, [`/combos/?target=${encodeURIComponent(expected.slug)}`], `${stage}: stale reverse lookup`);
  assert.equal(state.pairs, 0, `${stage}: unexpected alternative results`);
  assert.equal(state.shares, 1, `${stage}: missing or duplicate copy control`);
  assert.deepEqual(state.meta, [m.gameVersion, m.datasetVersion, new Date(m.generatedAt).toISOString().slice(0, 10), m.sourceRevision, m.verificationStatus],
    `${stage}: browser and pinned dataset metadata differ`);
  const other = recipeEvidence.recipes[recipe.kind === "ordinary" ? "special" : "ordinary"];
  assert.ok(!state.text.includes(other.lookup.child.name), `${stage}: previous offspring still present`);
}

async function expectNoRecipe(path, values, heading, stage) {
  const state = await parentState();
  assert.ok(state.production && state.visible && !state.ready, `${stage}: stale or hidden result panel`);
  assert.equal(state.href, new URL(path, siteOrigin).href, `${stage}: stale or substituted share URL`);
  assert.deepEqual(state.values, values, `${stage}: wrong invalid input state`);
  assert.deepEqual(state.headings, [heading], `${stage}: expected the empty or invalid selection state`);
  assert.equal(state.label, heading === "Choose a Pal to get started" ? "Expected offspring" : "No validated result", `${stage}: wrong status`);
  assert.ok(!state.titles.length && !state.shares && !state.pairs && !state.targets.length,
    `${stage}: derived child, pair, reverse link or share action survived invalid input`);
  for (const recipe of Object.values(recipeEvidence.recipes)) {
    assert.ok(!state.text.includes(recipe.lookup.child.name), `${stage}: stale offspring ${recipe.lookup.child.name}`);
  }
  return state;
}

async function pressKey(key, code, windowsVirtualKeyCode, text) {
  const event = { key, code, windowsVirtualKeyCode };
  await call("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", ...event, ...(text ? { text } : {}) });
  await call("Input.dispatchKeyEvent", { type: "keyUp", ...event });
}

async function editParent(field, value) {
  const focused = await evaluate(`(() => {
    const input = document.getElementById(${JSON.stringify(field)});
    input.focus(); input.select();
    return document.activeElement === input;
  })()`);
  assert.ok(focused, `cannot focus ${field}`);
  // CDP edits the real focused field; never assign .value or synthesize a
  // submit event. Backspace must clear the result before native validation.
  if (value) await call("Input.insertText", { text: value });
  else await pressKey("Backspace", "Backspace", 8);
}

async function submitParents() {
  assert.ok(await evaluate(`(() => {
    const submit = document.querySelector('[data-parents-form] button[type=submit]');
    submit.focus(); return document.activeElement === submit;
  })()`), "cannot focus Calculate offspring");
  await pressKey("Enter", "Enter", 13, "\r");
}

async function enterRecipe(recipe) {
  const values = parentValues(recipe);
  for (const [index, field] of parentFields.entries()) await editParent(field, values[index]);
  await submitParents();
  await expectRecipe(recipe, `keyboard ${recipe.kind}`);
}

async function checkRecipeGuide(width) {
  const label = `${width}px ${checksPath}`;
  if (!production || recipeEvidence.ok !== true || recipeEvidence.publishable !== true) {
    const reason = !production ? "a production build is required" : recipeEvidence.diagnostics.join("; ");
    failures.push(`${label}: prefill, clipboard, keyboard and query checks NOT RUN: ${reason}`);
    return;
  }
  const { ordinary, special } = recipeEvidence.recipes;
  if (ordinary.expected.id === special.expected.id) {
    failures.push(`${label}: replacement regression requires different independently verified offspring`);
    return;
  }
  await call("Page.bringToFront");
  for (const recipe of [ordinary, special]) {
    const stage = `${label} ${recipe.kind} prefill and clipboard`;
    const passed = await scenario(stage, async () => {
      await navigate(checksPath, guideReady);
      const card = `main [data-recipe="${recipe.kind}"]`;
      const link = `${card} a[data-recipe-forward="${recipe.kind}"]`;
      await checkSurface(width, checksPath, [card, `${card} .recipe-outcome`, link]);
      const published = await evaluate(`(() => {
        const card = document.querySelector(${JSON.stringify(card)});
        const link = document.querySelector(${JSON.stringify(link)});
        return { href: link?.getAttribute('href'), label: card?.querySelector('.recipe-outcome')?.textContent.trim(),
          count: document.querySelectorAll('main [data-recipe-forward]').length };
      })()`);
      const { parentA, parentB } = recipe.requiredInputs;
      assert.equal(published.count, 2, "expected two recipe links");
      assert.equal(published.label, `${parentA.name} + ${parentB.name} → ${recipe.lookup.child.name}`, "wrong published outcome");
      assert.equal(published.href, recipe.href, "published prefill disagrees with pinned evidence");
      await clickControl(link);
      await waitFor(atRoute(recipe.href, resultReady), `actual ${recipe.kind} link to open ${recipe.href}`);
      await checkSurface(width, "/", ["#parentA", "#parentB", "[data-result] .result-title", "[data-result] [data-share-result]"]);
      await expectRecipe(recipe, "clicked prefill");
      const copied = await copyShareLink();
      assert.ok(copied === new URL(recipe.href, siteOrigin).href, "copied URL differs from the verified prefill");
      const shared = new URL(copied);
      // Leave the document first: a same-URL fragment navigation could leave
      // the already rendered result intact without testing URL restoration.
      await navigate(checksPath, guideReady);
      await navigate(`${shared.pathname}${shared.search}${shared.hash}`, resultReady);
      await expectRecipe(recipe, "reopened clipboard URL");
    });
    if (passed) recipeRuns.push(stage);
  }

  for (const [index, field] of parentFields.entries()) {
    for (const bad of ["", "not-a-real-pal"]) {
      const invalid = `${bad ? "unknown" : "missing"} ${field}`;
      const keyboard = `${label} keyboard ordinary → ${invalid} → special`;
      const keyboardPassed = await scenario(keyboard, async () => {
        await navigate("/#calculator");
        await enterRecipe(ordinary);
        const values = parentValues(ordinary);
        values[index] = bad;
        await editParent(field, bad);
        const empty = "Choose a Pal to get started";
        await expectNoRecipe("/#calculator", values, empty, "immediately after editing");
        await submitParents();
        const state = await expectNoRecipe("/#calculator", values, bad ? "Check this selection" : empty, "after Enter");
        assert.deepEqual(state.missing, bad ? [] : [field], "native required-field validity mismatch");
        if (!bad) assert.equal(state.focused, field, "native validation did not focus the missing parent");
        // No navigation or form reset between the three keyboard states.
        await enterRecipe(special);
      });
      if (keyboardPassed) recipeRuns.push(keyboard);

      const query = `${label} query ordinary → ${invalid} → special`;
      const queryPassed = await scenario(query, async () => {
        await navigate(ordinary.href, resultReady);
        await expectRecipe(ordinary, "initial query");
        const params = new URLSearchParams(ordinary.query);
        if (bad) params.set(field, bad); else params.delete(field);
        const path = `/?${params}#calculator`;
        await navigate(path, resultReady);
        await expectNoRecipe(path, ["", ""], "Invalid shared URL", "invalid query");
        await navigate(special.href, resultReady);
        await expectRecipe(special, "replacement query");
      });
      if (queryPassed) recipeRuns.push(query);
    }
  }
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
    // Both guides exercise the same real copy handler and clipboard.
    await scenario(`${label}: copy first recipe`, async () => {
      const copied = await copyShareLink();
      assert.ok(copied === new URL(href, siteOrigin).href, "copy share link must preserve the first recipe");
      shared = new URL(copied);
    });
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
  await scenario(`${width}px recipe regression setup`, () => checkRecipeGuide(width));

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
  if (production) {
    const entry = `main .prose a[href="${checksPath}"]`;
    check(await evaluate(`document.querySelectorAll(${JSON.stringify(entry)}).length === 1`), `${width}px: expected one contextual PalCalc recipe entry`);
    await checkSurface(width, "/palcalc/", [entry]);
  }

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
  check(sitemap.split(`<loc>https://palworldbreedingcombos.com${checksPath}</loc>`).length === 2, "production sitemap must include the recipe checks exactly once");
  check(await evaluate(`fetch(${JSON.stringify(checksPath)}).then(r => r.status === 200 && !r.redirected)`, true), `${checksPath}: expected HTTP 200 without a redirect`);
} else check(!sitemap.includes('<url>'), "candidate sitemap must be empty");

await navigate("/chain/");

const screenshot = await call("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
const absoluteScreenshot = resolve(screenshotPath);
await mkdir(dirname(absoluteScreenshot), { recursive: true });
await writeFile(absoluteScreenshot, Buffer.from(screenshot.data, "base64"));

// Per viewport: two clicked/clipboard round trips and four invalid cases
// through each of the keyboard and URL interfaces. No preview can pass this gate.
const expectedRecipeRuns = viewports.length * (2 + parentFields.length * 2 * 2);
check(production && recipeRuns.length === expectedRecipeRuns,
  `production recipe regression incomplete: ${recipeRuns.length}/${expectedRecipeRuns} scenarios verified`);
check(consoleErrors.length === 0, `console errors: ${consoleErrors.join("; ")}`);
check(networkErrors.length === 0, `network errors: ${networkErrors.join("; ")}`);
socket.close();

const report = {
  status: failures.length ? "fail" : "pass",
  build: production ? "production" : "candidate",
  viewports: viewports.map(({ width, height }) => `${width}x${height}`),
  responsiveRoutes: ["/", "/palcalc/", "/combos/", "/chain/", ...(production ? [anubisPath] : []), ...(recipeRuns.length ? [checksPath] : [])],
  recipeChecks: { expected: expectedRecipeRuns, completed: recipeRuns.length, scenarios: recipeRuns },
  consoleErrors: consoleErrors.length,
  networkErrors: networkErrors.length,
  screenshot: absoluteScreenshot,
  failures
};
console.log(JSON.stringify(report, null, 2));
if (failures.length) process.exit(1);
