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
const navigate = async (path, ready, destination = path) => {
  const navigation = await call("Page.navigate", { url: `${siteOrigin}${path}` });
  if (navigation.errorText) throw new Error(`Cannot load ${siteOrigin}${path}: ${navigation.errorText}`);
  if (ready) await waitFor(atRoute(destination, ready), `navigation to ${path}`);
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
  { width: 320, height: 568, deviceScaleFactor: 1, mobile: true },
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
    // The guide lead contains a wrapping inline link. Its union rectangle can
    // include whitespace that is not part of the link on a narrow phone.
    const rect = [...node.getClientRects()].filter(r => r.width && r.height && r.top >= 0 && r.bottom <= innerHeight)
      .sort((a, b) => b.width - a.width)[0];
    if (!rect) return null;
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

const breedingGuidePath = "/guide/";
const lookupReady = `!!document.querySelector('[data-target-result] .result-meta, [data-one-result] .result-meta')`;
const guideLookupReady = `document.readyState === 'complete' && !!document.querySelector('#guide-opening tbody')`;
const displayValue = (pal) => `${pal.paldexNo} · ${pal.name}`;
const lookupRuns = [];

async function checkHomeLayout(width, targetMode = false) {
  const layout = await evaluate(`(() => {
    const heading = document.querySelector('main .tool-heading');
    const workbench = document.querySelector('#calculator');
    const panel = workbench.querySelector('.inputs-panel');
    const fields = [...panel.querySelectorAll('input')];
    const result = workbench.querySelector('output');
    const visible = fields.every(field => {
      const rect = field.getBoundingClientRect();
      return rect.top >= -1 && rect.bottom <= innerHeight + 1 && rect.left >= -1 && rect.right <= innerWidth + 1
        && rect.width > 0 && rect.height >= 44 && !field.readOnly && !field.disabled;
    });
    return {
      fields: fields.map(field => field.id), visible,
      children: [...heading.children].map(node => node.tagName),
      hint: heading.querySelector('.lede')?.textContent.trim(),
      direct: heading.nextElementSibling === workbench,
      below: result.getBoundingClientRect().top >= panel.getBoundingClientRect().bottom - 1,
      active: workbench.querySelector('[aria-current=page]')?.textContent.trim(),
      examplesAbove: !!panel.querySelector('.pair-row, .result-title, .example-starters')
    };
  })()`);
  assert.deepEqual(layout.fields, targetMode ? ["targetPal"] : parentFields, `${width}px: wrong calculator fields`);
  assert.deepEqual(layout.children, ["H1", "P"], `${width}px: extra content above calculator`);
  assert.equal(layout.hint, "Search by English name or Paldeck number.");
  assert.equal(layout.active, targetMode ? "Target → Parents" : "Parents → Child");
  assert.ok(layout.visible && layout.below && layout.direct && !layout.examplesAbove,
    `${width}px: inputs must fit the first viewport with results and examples below`);
}

// Use the delivered table directly as the browser oracle, never the UI's
// matching function. Look up the gender column by species, not by field order.
function genderEvidence() {
  const byName = (name) => dataset.pals.find((pal) => pal.name === name);
  const katress = byName("Katress"), wixen = byName("Wixen");
  assert.ok(katress?.breedable && wixen?.breedable);
  const rows = dataset.combinations.filter((row) => [row.parentAId, row.parentBId].includes(katress.id)
    && [row.parentAId, row.parentBId].includes(wixen.id));
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => pals.get(row.childId)?.name).sort(), ["Katress Ignis", "Wixen Noct"]);
  assert.deepEqual(rows.map((row) => [row.parentAGender, row.parentBGender].join("/")).sort(), ["FEMALE/MALE", "MALE/FEMALE"]);
  assert.ok(rows.every((row) => row.verificationStatus === "verified"));
  const label = (row, pal) => `${pal.name} (${(row.parentAId === pal.id ? row.parentAGender : row.parentBGender).toLowerCase()})`;
  return { katress, wixen, rows, label };
}

async function expectGenderRows(evidence, a, b, path, selected = null) {
  const state = await parentState();
  assert.equal(state.href, new URL(path, siteOrigin).href, "Parent share state changed unexpectedly");
  assert.deepEqual(state.values, [displayValue(a), displayValue(b)]);
  assert.ok(state.visible && state.ready && state.shares === 1 && !state.titles.length);
  assert.equal(state.label, "Gender-dependent offspring");
  const actual = await evaluate(`(() => {
    const output = document.querySelector('[data-result]');
    const filter = output.querySelector('[data-gender-match]');
    return {
      selection: filter?.selectedOptions[0]?.textContent,
      options: [...filter.options].slice(1).map(option => option.textContent).sort(),
      rows: [...output.querySelectorAll('.pair-row')].map(row => [row.firstElementChild.textContent,
        row.lastElementChild.textContent, row.querySelector('a')?.getAttribute('href')]).sort()
    };
  })()`);
  const parents = (row) => `${evidence.label(row, a)} + ${evidence.label(row, b)}`;
  const expected = evidence.rows.map((row) => {
    const pal = pals.get(row.childId);
    return [parents(row), pal.name, `/?mode=target&target=${pal.slug}#calculator`];
  });
  assert.deepEqual(actual.options, evidence.rows.map(parents).sort());
  assert.equal(actual.selection, selected || "Compare all assignments");
  assert.deepEqual(actual.rows, expected.filter(([pair]) => !selected || pair === selected).sort(),
    "The child or gender labels no longer match the selected species");
}

async function expectClearedLookup(stage, error = false) {
  const state = await evaluate(`(() => {
    const panels = [...document.querySelectorAll('[data-target-result], [data-one-result]')];
    return {
      stale: panels.some(panel => panel.classList.contains('result-ready') || panel.querySelector('.pair-row, .pair-list, .result-title, .result-count, [data-share-result], [data-show-all-pairs], a')),
      visible: panels.filter(panel => panel.getClientRects().length).map(panel => panel.querySelector('.result-label')?.textContent),
      query: location.search
    };
  })()`);
  assert.ok(!state.stale && state.visible.length === 1, `${stage}: previous output survived the edit`);
  if (error) assert.equal(state.visible[0], "No validated result", stage);
  return state.query;
}

async function expectSingleLookup(evidence, pal, oneParent, typed = false) {
  const selector = oneParent ? "[data-one-result]" : "[data-target-result]";
  const state = await evaluate(`(() => {
    const output = document.querySelector(${JSON.stringify(selector)});
    const input = document.getElementById(${JSON.stringify(oneParent ? "oneParent" : "targetPal")});
    output.querySelector('[data-show-all-pairs]')?.click();
    return {
      title: output.querySelector('h3')?.textContent, value: input.value,
      ready: output.classList.contains('result-ready') && !!output.getClientRects().length && !input.disabled && !input.readOnly,
      shares: document.querySelectorAll('.calculator-grid [data-share-result]').length,
      rows: [...output.querySelectorAll('.pair-row')].map(row => [row.firstElementChild.textContent, row.lastElementChild.textContent]),
      query: location.search
    };
  })()`);
  assert.equal(state.value, typed ? pal.name : displayValue(pal));
  assert.equal(state.title, pal.name);
  assert.ok(state.ready && state.shares === 1, "Missing or stale reverse result");
  assert.equal(state.query, oneParent ? `?mode=one-parent&parent=${pal.slug}` : `?mode=target&target=${pal.slug}`);
  const { katress, wixen, rows, label } = evidence;
  if (oneParent) {
    const partner = pal.id === katress.id ? wixen : katress;
    const expected = rows.map((row) => [`${label(row, pal)} + ${label(row, partner)}`, pals.get(row.childId).name]).sort();
    assert.deepEqual(state.rows.filter(([pair]) => pair.includes(`${partner.name} (`)).sort(), expected,
      "One-parent gender labels or offspring do not match the selected parent");
  } else {
    const row = rows.find((item) => item.childId === pal.id);
    const expected = [label(row, katress), label(row, wixen)].sort();
    const matching = state.rows.filter((pair) => pair.some((name) => name.startsWith("Katress ("))
      && pair.some((name) => name.startsWith("Wixen (")));
    assert.deepEqual(matching.map((pair) => pair.sort()), [expected], "Reverse lookup used the wrong gender assignment");
  }
}

async function checkGenderGuide(width, evidence) {
  const { katress, wixen, rows } = evidence;
  const pairPath = (a, b) => `/?mode=parents&parentA=${a.slug}&parentB=${b.slug}#calculator`;
  const forward = pairPath(katress, wixen);
  const swapped = pairPath(wixen, katress);
  await navigate(breedingGuidePath, guideLookupReady);
  const lead = 'main .page-hero .lede a';
  assert.equal(await evaluate(`document.querySelector('${lead}').getAttribute('href')`), forward);
  assert.equal(await evaluate(`document.querySelectorAll('main a[href="${checksPath}"]').length`), 1);
  await clickControl(lead);
  await waitFor(atRoute(forward, resultReady), "guide's real parents prefill");
  await checkHomeLayout(width);
  await checkSurface(width, "/", ["#parentA", "#parentB", "[data-gender-match]", "[data-result] .pair-row"]);
  await expectGenderRows(evidence, katress, wixen, forward);
  const options = await evaluate(`(() => {
    const match = document.querySelector('[data-gender-match]');
    match.focus(); return [...match.options].map(option => option.textContent);
  })()`);
  assert.equal(options.length, 3);
  for (const option of options.slice(1)) {
    await pressKey("ArrowDown", "ArrowDown", 40);
    await expectGenderRows(evidence, katress, wixen, forward, option);
  }
  await pressKey("Home", "Home", 36);
  await expectGenderRows(evidence, katress, wixen, forward);
  await editParent("parentA", "not-a-real-pal");
  const badValues = ["not-a-real-pal", displayValue(wixen)];
  await expectNoRecipe("/#calculator", badValues, "Choose a Pal to get started", "gender rows cleared on edit");
  await submitParents();
  await expectNoRecipe("/#calculator", badValues, "Check this selection", "unknown parent after Enter");
  await editParent("parentA", displayValue(wixen));
  await editParent("parentB", displayValue(katress));
  await submitParents();
  await expectGenderRows(evidence, wixen, katress, swapped);
  await editParent("parentB", "");
  await expectNoRecipe("/#calculator", [displayValue(wixen), ""], "Choose a Pal to get started", "missing swapped parent");
  await enterRecipe(recipeEvidence.recipes.ordinary);
  await navigate(forward, resultReady);
  await expectGenderRows(evidence, katress, wixen, forward);
  for (const extra of ["&parentA=wixen", "&mode=target", "&parent=katress", "&target=wixen-noct"]) {
    const bad = forward.replace("#calculator", `${extra}#calculator`);
    await navigate(bad, resultReady);
    await expectNoRecipe(bad, ["", ""], "Invalid shared URL", "conflicting parent query");
  }
  await navigate(swapped, resultReady);
  await expectGenderRows(evidence, wixen, katress, swapped);
  await navigate(recipeEvidence.recipes.ordinary.href, resultReady);
  await expectRecipe(recipeEvidence.recipes.ordinary, "ordinary query replaces gender rows");
  for (const row of rows) {
    const target = pals.get(row.childId);
    const path = `/?mode=target&target=${target.slug}#calculator`;
    await navigate(breedingGuidePath, guideLookupReady);
    await clickControl(`#guide-opening a[href="${path}"]`);
    await waitFor(atRoute(path, lookupReady), `guide target ${target.name}`);
    await checkHomeLayout(width, true);
    await expectSingleLookup(evidence, target, false);
  }
}

async function checkSingleTransitions(width, evidence, route, oneParent, shorthand) {
  const key = oneParent ? "parent" : "target";
  const mode = oneParent ? "one-parent" : "target";
  const field = oneParent ? "oneParent" : "targetPal";
  const [first, second] = oneParent ? [evidence.katress, evidence.wixen] : evidence.rows.map((row) => pals.get(row.childId));
  const path = (value, short = shorthand) => `${route}?${short ? "" : `mode=${mode}&`}${key}=${value}`;
  const openValid = async (pal) => {
    await navigate(path(pal.slug), lookupReady, path(pal.slug, false));
    await expectSingleLookup(evidence, pal, oneParent);
  };
  await openValid(first);
  if (route === "/") await checkHomeLayout(width, true);
  for (const invalid of ["", "not-a-real-pal"]) {
    await editParent(field, invalid);
    const query = await expectClearedLookup("immediately after keyboard edit");
    assert.equal(query, route === "/" ? "?mode=target" : "", "Old share selection survived an edit");
    await pressKey("Enter", "Enter", 13, "\r");
    await expectClearedLookup("invalid lookup after Enter", true);
    await editParent(field, second.name);
    await pressKey("Enter", "Enter", 13, "\r");
    await expectSingleLookup(evidence, second, oneParent, true);
    await editParent(field, first.name);
    await pressKey("Enter", "Enter", 13, "\r");
    await expectSingleLookup(evidence, first, oneParent, true);
  }
  for (const invalid of [path(""), path("not-a-real-pal"), `${path(first.slug)}&${key}=${second.slug}`,
    `${path(first.slug)}&parentA=katress`, `${path(first.slug)}&mode=${shorthand ? "parents" : mode}`]) {
    await navigate(invalid, lookupReady);
    assert.equal(await expectClearedLookup(`invalid URL ${invalid}`, true), new URL(invalid, siteOrigin).search);
    assert.equal(await evaluate(`document.getElementById('${field}').value`), "", "Invalid query supplied a default selection");
    await openValid(second);
    await openValid(first);
  }
}

async function checkGuideLookups(width) {
  const evidence = genderEvidence();
  const guideLabel = `${width}px guide prefill, gender choices, swapped inputs and reverse links`;
  if (await scenario(guideLabel, () => checkGenderGuide(width, evidence))) lookupRuns.push(guideLabel);
  for (const [route, oneParent, shorthand] of [["/", false, false], ["/combos/", false, false], ["/combos/", false, true],
    ["/combos/", true, false], ["/combos/", true, true]]) {
    const label = `${width}px ${route} ${oneParent ? "one-parent" : "target"} ${shorthand ? "short" : "explicit"} keyboard and URL recovery`;
    if (await scenario(label, () => checkSingleTransitions(width, evidence, route, oneParent, shorthand))) lookupRuns.push(label);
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
  await scenario(`${width}px first-screen calculator layout`, () => checkHomeLayout(width));

  if (production) {
    await scenario(`${width}px guide lookup regression setup`, () => checkGuideLookups(width));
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
const expectedLookupRuns = viewports.length * 6;
check(production && lookupRuns.length === expectedLookupRuns,
  `guide and lookup regression incomplete: ${lookupRuns.length}/${expectedLookupRuns} scenarios verified`);
check(consoleErrors.length === 0, `console errors: ${consoleErrors.join("; ")}`);
check(networkErrors.length === 0, `network errors: ${networkErrors.join("; ")}`);
socket.close();

const report = {
  status: failures.length ? "fail" : "pass",
  build: production ? "production" : "candidate",
  viewports: viewports.map(({ width, height }) => `${width}x${height}`),
  responsiveRoutes: ["/", "/palcalc/", "/combos/", "/chain/", ...(production ? [anubisPath, breedingGuidePath] : []), ...(recipeRuns.length ? [checksPath] : [])],
  recipeChecks: { expected: expectedRecipeRuns, completed: recipeRuns.length, scenarios: recipeRuns },
  lookupChecks: { expected: expectedLookupRuns, completed: lookupRuns.length, scenarios: lookupRuns },
  consoleErrors: consoleErrors.length,
  networkErrors: networkErrors.length,
  screenshot: absoluteScreenshot,
  failures
};
console.log(JSON.stringify(report, null, 2));
if (failures.length) process.exit(1);
