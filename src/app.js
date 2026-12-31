import { findShortestChain } from "./chain-engine.js";
import { buildParentPairs, findOffspring } from "./pair-engine.js";

const root = document.documentElement;
const datasetUrl = root.dataset.datasetUrl;

let dataset;
let palsById;
let palsByLookup;

const track = (name, props = {}) => window.pbcTrack?.(name, props);

const combinations = () => dataset.combinations || dataset.specialCombinations.map((combo) => ({
  ...combo, parentAGender: "WILDCARD", parentBGender: "WILDCARD"
}));

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>'"]/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;"
  })[char]);
}

const displayPal = (pal) => pal ? `${pal.paldexNo} · ${pal.name}` : "";
const lookupKey = (value) => String(value ?? "").trim().toLowerCase();
const resolvePal = (value) => {
  const key = lookupKey(value);
  return key ? palsByLookup.get(key) : undefined;
};
const sharedPal = (params, key) => params.getAll(key).length === 1 ? resolvePal(params.get(key)) : undefined;
const setPalInput = (input, pal) => { input.value = displayPal(pal); };

function buildLookup() {
  palsByLookup = new Map();
  for (const pal of dataset.pals) {
    [pal.id, pal.slug, pal.name, pal.paldexNo, displayPal(pal), ...(pal.aliases || [])]
      .forEach((value) => palsByLookup.set(lookupKey(value), pal));
  }
}

function updateQuery(values) {
  const params = new URLSearchParams();
  Object.entries(values).forEach(([key, value]) => { if (value) params.set(key, value); });
  history.replaceState(null, "", `${location.pathname}${params.size ? `?${params}` : ""}${location.hash}`);
}

function shareMarkup() {
  return '<div class="result-actions"><button class="button secondary share-button" type="button" data-share-result>Copy share link</button><span class="share-feedback" data-share-feedback role="status" aria-live="polite"></span></div>';
}

const metaMarkup = () => {
  const manifest = dataset.manifest;
  const generated = new Date(manifest.generatedAt).toISOString().slice(0, 10);
  return `<div class="result-meta"><span>Game version <b>${escapeHtml(manifest.gameVersion)}</b></span><span>Dataset <b>${escapeHtml(manifest.datasetVersion)}</b></span><span>Generated <b>${escapeHtml(generated)}</b></span><span>Source revision <b>${escapeHtml(manifest.sourceRevision)}</b></span><span>Verification <b>${escapeHtml(manifest.verificationStatus)}</b></span></div>`;
};

function findChild(parentAId, parentBId) {
  return findOffspring(parentAId, parentBId, { palsById, combinations: combinations(), specialCombinations: dataset.specialCombinations });
}

function parentLabel(pal, gender) {
  return gender === "WILDCARD" ? pal.name : `${pal.name} (${gender.toLowerCase()})`;
}

function renderGenderChoices(output, choices) {
  const records = choices.map((row) => ({
    parents: `${parentLabel(palsById.get(row.parentAId), row.parentAGender)} + ${parentLabel(palsById.get(row.parentBId), row.parentBGender)}`,
    child: palsById.get(row.childId)
  }));
  // A share URL identifies two species, not the individuals in a Palbox.
  // Start with the complete comparison and only narrow it by explicit choice.
  const filter = records.length > 1 ? `<div class="gender-match"><label for="genderMatch">Match your Pals’ genders</label><select class="select-native" id="genderMatch" data-gender-match><option value="">Compare all assignments</option>${records.map(({ parents }, index) => `<option value="${index}">${escapeHtml(parents)}</option>`).join("")}</select><small class="field-help">Share links reopen all assignments for these two species.</small></div>` : "";
  output.classList.add("result-ready");
  output.innerHTML = `<p class="result-label">Gender-dependent offspring</p><h3>Match both parents’ genders</h3><p>Check the gender beside each name against your Pals in the Breeding Farm. Input order does not set gender.</p>${filter}<div class="pair-list"></div>${root.dataset.build === "production" ? '<p><a class="text-link" href="/guide/#guide-opening">How to read the PalCalc v1.22.0 gender records →</a></p>' : ""}${shareMarkup()}${metaMarkup()}`;
  const list = output.querySelector(".pair-list");
  const select = output.querySelector("[data-gender-match]");
  const show = () => {
    const selected = select?.value ?? "";
    const rows = records.filter((row, index) => selected === "" || selected === String(index));
    list.innerHTML = rows.map(({ parents, child }) => `<div class="pair-row"><span>${escapeHtml(parents)}</span><span>→</span><span><a class="text-link" href="/?mode=target&amp;target=${encodeURIComponent(child.slug)}#calculator" aria-label="Find parent pairs for ${escapeHtml(child.name)}">${escapeHtml(child.name)}</a></span></div>`).join("");
  };
  select?.addEventListener("change", show);
  show();
}

const parentPairs = (targetId) => buildParentPairs({ targetId, pals: dataset.pals, combinations: combinations() });

function renderError(output, message, heading = "Check this selection") {
  output.classList.remove("result-ready", "hidden");
  output.innerHTML = `<div class="empty-egg" aria-hidden="true"><span></span></div><p class="result-label">No validated result</p><h3>${escapeHtml(heading)}</h3><p>${escapeHtml(message)}</p>${metaMarkup()}`;
}

function activateLookup(output, alternate) {
  output.classList.remove("hidden");
  if (!alternate) return;
  alternate.classList.remove("result-ready");
  alternate.classList.add("hidden");
  alternate.replaceChildren();
}

// Invalidate on the edit itself, before blur, Enter or native required-field
// validation. A hidden result from the other All Combos field is stale too.
function clearOnEdit(control, output, emptyQuery = {}, alternate = null) {
  const initial = output.innerHTML || '<p class="result-label">Partner results</p><h3>Choose a parent Pal</h3>';
  control.addEventListener("input", () => {
    if (!output.classList.contains("hidden") && !output.querySelector(".result-meta")) return;
    activateLookup(output, alternate);
    output.classList.remove("result-ready");
    output.innerHTML = initial;
    updateQuery(emptyQuery);
  });
}

function initParentsCalculator(params) {
  const form = document.querySelector("[data-parents-form]");
  if (!form) return;
  const output = document.querySelector("[data-result]");
  clearOnEdit(form.querySelector(".inputs-panel"), output);
  const render = () => {
    const parentAInput = form.elements.namedItem("parentA");
    const parentBInput = form.elements.namedItem("parentB");
    const parentA = resolvePal(parentAInput.value);
    const parentB = resolvePal(parentBInput.value);
    const result = findChild(parentA?.id, parentB?.id);
    track("use", { mode: "parents", reason: result.ok ? undefined : result.message });
    if (!result.ok) return renderError(output, result.message);
    updateQuery({ mode: "parents", parentA: parentA.slug, parentB: parentB.slug });
    if (result.choices) {
      renderGenderChoices(output, result.choices);
      track("calculate", { mode: "parents", result: "gender-dependent" });
      return;
    }
    output.classList.add("result-ready");
    output.innerHTML = `<p class="result-label">Expected offspring</p><h3 class="result-title">${escapeHtml(result.child.name)}</h3><p>Rule type: ${escapeHtml(result.rule)}. Verification: ${escapeHtml(result.verification)}.</p><p><a class="text-link" href="/combos/?target=${encodeURIComponent(result.child.slug)}">Find parent pairs for ${escapeHtml(result.child.name)} →</a></p>${shareMarkup()}${metaMarkup()}`;
    track("calculate", { mode: "parents", result: result.child.slug });
  };
  form.addEventListener("submit", (event) => { event.preventDefault(); render(); });
  if (["mode", "parentA", "parentB", "parent", "target"].some((key) => params.has(key))) {
    const a = sharedPal(params, "parentA");
    const b = sharedPal(params, "parentB");
    if (params.get("mode") !== "parents" || params.getAll("mode").length !== 1 || !a || !b || params.has("target") || params.has("parent")) {
      return renderError(output, "Choose two valid parents from the active dataset.", "Invalid shared URL");
    }
    setPalInput(form.elements.namedItem("parentA"), a); setPalInput(form.elements.namedItem("parentB"), b); render();
  }
}

function initTargetLookup(params) {
  const input = document.querySelector("[data-target-select]");
  const output = document.querySelector("[data-target-result]");
  const oneParentOutput = document.querySelector("[data-one-result]");
  const runButton = document.querySelector("[data-run-target]");
  if (!input || !output) return;
  const onHome = Boolean(input.closest("[data-home-target]"));
  clearOnEdit(input, output, onHome ? { mode: "target" } : {}, oneParentOutput);
  const render = () => {
    activateLookup(output, oneParentOutput);
    const target = resolvePal(input.value);
    if (!target) {
      const reason = "Enter a Pal name or Paldeck number from the suggestions.";
      track("result", { mode: "target", reason });
      return renderError(output, reason);
    }
    updateQuery({ mode: "target", target: target.slug });
    const pairs = parentPairs(target.id);
    if (!pairs.length) {
      const reason = "No direct parent pairs are available for this target in the active dataset.";
      track("result", { mode: "target", target: target.slug, reason });
      return renderError(output, reason);
    }
    const renderPairs = (showAll = false) => {
      const visiblePairs = showAll ? pairs : pairs.slice(0, 24);
      output.classList.add("result-ready");
      output.innerHTML = `<p class="result-label">Direct parent combinations</p><h3>${escapeHtml(target.name)}</h3><p class="result-count">Showing ${visiblePairs.length.toLocaleString()} of ${pairs.length.toLocaleString()} validated pairs</p><div class="pair-list">${visiblePairs.map((pair) => `<div class="pair-row"><span>${escapeHtml(parentLabel(pair.parentA, pair.parentAGender))}</span><span>+</span><span>${escapeHtml(parentLabel(pair.parentB, pair.parentBGender))}</span></div>`).join("")}</div>${!showAll && pairs.length > visiblePairs.length ? `<button class="button secondary result-more" type="button" data-show-all-pairs>Show all ${pairs.length.toLocaleString()} combinations</button>` : ""}${shareMarkup()}${metaMarkup()}`;
      if (onHome) {
        output.querySelector(".result-count").insertAdjacentHTML("afterend", `<p>Missing a parent? <a class="text-link" href="/chain/?target=${encodeURIComponent(target.slug)}#chain-planner">Plan for ${escapeHtml(target.name)} from your Palbox →</a> The planner skips gender-specific pairs.</p>`);
      }
      output.querySelector("[data-show-all-pairs]")?.addEventListener("click", () => renderPairs(true));
    };
    track("result", { mode: "target", target: target.slug, resultCount: pairs.length });
    track("calculate", { mode: "target", target: target.slug, resultCount: pairs.length });
    renderPairs();
  };
  input.addEventListener("change", render);
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    render();
  });
  runButton?.addEventListener("click", render);
  // The home mode tab opens an empty lookup; shared selections still use strict validation.
  if (onHome && params.getAll("mode").length === 1 && !params.has("target")
    && !["parent", "parentA", "parentB"].some((key) => params.has(key))) return;
  if (params.has("target") || params.get("mode") === "target") {
    const target = sharedPal(params, "target");
    if (!target || params.getAll("mode").length > 1 || (params.has("mode") && params.get("mode") !== "target")
      || params.has("parent") || params.has("parentA") || params.has("parentB")) {
      return renderError(output, "Choose one valid target from the active dataset.", "Invalid shared URL");
    }
    setPalInput(input, target); render();
  }
}

function initOneParent(params) {
  const input = document.querySelector("[data-one-parent]");
  const output = document.querySelector("[data-one-result]");
  const targetOutput = document.querySelector("[data-target-result]");
  const runButton = document.querySelector("[data-run-one-parent]");
  if (!input || !output) return;
  clearOnEdit(input, output, {}, targetOutput);
  const render = () => {
    activateLookup(output, targetOutput);
    const parent = resolvePal(input.value);
    if (!parent) {
      const reason = "Enter a Pal name or Paldeck number from the suggestions.";
      track("result", { mode: "one-parent", reason });
      return renderError(output, reason);
    }
    updateQuery({ mode: "one-parent", parent: parent.slug });
    const results = combinations().filter((combo) => combo.parentAId === parent.id || combo.parentBId === parent.id)
      .map((combo) => {
        const parentIsA = combo.parentAId === parent.id;
        return {
          partner: palsById.get(parentIsA ? combo.parentBId : combo.parentAId),
          parentGender: parentIsA ? combo.parentAGender : combo.parentBGender,
          partnerGender: parentIsA ? combo.parentBGender : combo.parentAGender,
          child: palsById.get(combo.childId)
        };
      });
    if (!results.length) {
      const reason = "No validated partner results exist for this Pal in the active dataset.";
      track("result", { mode: "one-parent", parent: parent.slug, reason });
      return renderError(output, reason);
    }
    output.classList.add("result-ready");
    output.innerHTML = `<p class="result-label">Partner results</p><h3>${escapeHtml(parent.name)}</h3><div class="pair-list">${results.map((item) => `<div class="pair-row"><span>${item.parentGender !== "WILDCARD" ? `${escapeHtml(parentLabel(parent, item.parentGender))} + ` : "+ "}${escapeHtml(parentLabel(item.partner, item.partnerGender))}</span><span>→</span><span>${escapeHtml(item.child.name)}</span></div>`).join("")}</div>${shareMarkup()}${metaMarkup()}`;
    track("result", { mode: "one-parent", parent: parent.slug, resultCount: results.length });
    track("calculate", { mode: "one-parent", parent: parent.slug, resultCount: results.length });
  };
  input.addEventListener("change", render);
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    render();
  });
  runButton?.addEventListener("click", render);
  if (params.has("parent") && !params.has("target") && params.get("mode") !== "target") {
    const parent = sharedPal(params, "parent");
    if (!parent || params.getAll("mode").length > 1 || (params.has("mode") && params.get("mode") !== "one-parent")
      || params.has("parentA") || params.has("parentB")) {
      activateLookup(output, targetOutput);
      return renderError(output, "Choose one valid parent from the active dataset.", "Invalid shared URL");
    }
    setPalInput(input, parent); render();
  }
}

function renderChainResult(output, target, result) {
  track("use", { mode: "chain", target: target.slug, reason: result.reason || (result.ok ? undefined : result.message) });
  if (!result.ok) return renderError(output, `${result.message} If a parent is missing, try it as your target first to see whether you can breed it.`);
  output.classList.add("result-ready");
  output.innerHTML = `<p class="result-label">Shortest available chain</p><h3>${result.steps.length ? `${result.steps.length} breeding step${result.steps.length === 1 ? "" : "s"}` : "Already in your Palbox"}</h3><div class="pair-list">${result.steps.map((step) => `<div class="pair-row"><span>${escapeHtml(palsById.get(step.parentAId).name)} + ${escapeHtml(palsById.get(step.parentBId).name)}</span><span>→</span><span>${escapeHtml(palsById.get(step.childId).name)}</span></div>`).join("")}</div>${shareMarkup()}${metaMarkup()}`;
  track("chain", { target: target.slug, steps: result.steps.length });
}

// Keep the public preset in sync with buildWorkedExample. No personal IDs enter its URL.
function twoStepExample() {
  const starters = ["Dinossom Lux", "Wumpo Botan"].map(resolvePal);
  if (starters.some((pal) => !pal?.breedable) || starters[0].id === starters[1].id) return null;
  const ownedIds = starters.map((pal) => pal.id);
  const first = findChild(...ownedIds);
  const middle = first.child;
  const target = resolvePal("Felbat");
  if (!first.ok || !middle?.breedable || middle.name !== "Nyafia" || ownedIds.includes(middle.id) || !target?.breedable) return null;
  const rows = combinations();
  const unrestricted = (row) => row.parentAGender === "WILDCARD" && row.parentBGender === "WILDCARD";
  const usesMiddle = (row) => (row.parentAId === middle.id && ownedIds.includes(row.parentBId))
    || (row.parentBId === middle.id && ownedIds.includes(row.parentAId));
  const result = findShortestChain({ ownedIds, targetId: target.id, constraints: { excludeLegendary: false, excludeUnavailable: false }, pals: dataset.pals, combinations: rows });
  if (!result.ok || result.steps.length !== 2 || result.steps[0].childId !== middle.id
    || !usesMiddle(result.steps[1]) || result.steps[1].childId !== target.id) return null;
  for (const step of result.steps) {
    const direct = findChild(step.parentAId, step.parentBId);
    const reverse = parentPairs(step.childId);
    if (!unrestricted(step) || !direct.ok || direct.child?.id !== step.childId
      || !reverse.some((pair) => pair.parentAId === step.parentAId && pair.parentBId === step.parentBId && unrestricted(pair))) return null;
  }
  return { starters, middle, target, result };
}

function initChainExample(form, output, params) {
  // This branch never mounts the Palbox editor or its persistence handlers.
  const panel = form.querySelector(".inputs-panel");
  const heading = form.closest(".workbench")?.querySelector(".workbench-head");
  const intro = document.querySelector("[data-chain-intro]");
  if (intro) intro.textContent = "Run the example without changing your saved Palbox.";
  const exit = '<a class="button secondary full" href="/chain/#chain-planner" data-exit-example>Return to my Palbox</a>';
  if (heading) heading.innerHTML = '<div><p class="section-kicker">Two-step example</p><h2>Try a temporary starting pair</h2></div><p>This example does not read or change your saved Palbox.</p>';
  const valid = params.getAll("example").length === 1 && params.get("example") === "two-step"
    && !["target", "owned", "parent", "parentA", "parentB", "mode", "excludeLegendary", "excludeUnavailable"].some((key) => params.has(key));
  const run = () => {
    const example = valid ? twoStepExample() : null;
    if (!example) {
      panel.innerHTML = exit;
      return renderError(output, valid ? "The active dataset does not provide a validated two-step example. Return to your Palbox to plan another route." : "Open the two-step example without extra planner selections, or return to your Palbox.", valid ? "Example unavailable" : "Invalid shared URL");
    }
    const { starters, middle, target, result } = example;
    if (!panel.querySelector("[data-run-example]")) {
      panel.innerHTML = `<label for="chainTarget">Target Pal</label><input class="select-native pal-search" type="text" id="chainTarget" name="target" readonly value="${escapeHtml(displayPal(target))}"><p class="example-starters">Temporary starting Pals: ${starters.map((pal) => escapeHtml(pal.name)).join(" + ")}</p><button class="button primary full" type="submit" data-run-example>Run example again</button><small class="field-help">Both exclusions are off. Only these two Pals are used for this calculation.</small>${exit}`;
    }
    updateQuery({ example: "two-step" });
    renderChainResult(output, target, result);
    output.querySelector(".pair-list").insertAdjacentHTML("afterend", `<p>Missing ${escapeHtml(middle.name)}? Hatch it in step 1, then use it as a parent in step 2. <a class="text-link" href="/combos/?target=${encodeURIComponent(middle.slug)}">See other pairs for ${escapeHtml(middle.name)} →</a></p>`);
  };
  form.addEventListener("submit", (event) => { event.preventDefault(); run(); });
  run();
}

function initChain(params) {
  const form = document.querySelector("[data-chain-form]");
  const output = document.querySelector("[data-chain-result]");
  if (!form || !output) return;
  if (params.has("example")) return initChainExample(form, output, params);
  const ownedInputs = [...form.querySelectorAll("[name=owned]")];
  const ownedSearch = form.querySelector("[data-owned-search]");
  const addOwnedButton = form.querySelector("[data-add-owned]");
  const ownedFeedback = form.querySelector("[data-owned-feedback]");
  const ownedSummary = form.querySelector("[data-owned-summary]");
  let saved = [];
  try {
    saved = JSON.parse(localStorage.getItem("pbc-owned-pals") || "[]");
    if (!Array.isArray(saved)) saved = [];
  } catch {
    // A read failure must not delete or replace an existing collection.
    if (ownedFeedback) ownedFeedback.textContent = "Your saved Palbox could not be read. You can still plan in this tab.";
  }
  ownedInputs.forEach((input) => { input.checked = saved.includes(input.value); });

  const selectedOwned = () => ownedInputs.filter((input) => input.checked);
  const refreshOwned = () => {
    const selected = selectedOwned();
    if (!ownedSummary) return;
    if (!selected.length) {
      ownedSummary.innerHTML = "<p>No owned Pals added yet.</p>";
      return;
    }
    ownedSummary.innerHTML = `<div class="owned-summary-head"><strong>${selected.length} selected</strong><span>Ready to plan</span></div><div class="owned-chips">${selected.map((input) => {
      const pal = palsById.get(input.value);
      return `<button type="button" data-remove-owned="${escapeHtml(input.value)}" aria-label="Remove ${escapeHtml(pal.name)} from my Palbox">${escapeHtml(pal.name)} <span aria-hidden="true">×</span></button>`;
    }).join("")}</div>`;
  };

  // Initialization, calculation and sharing are read-only. Persist explicit edits only.
  const saveOwned = () => {
    refreshOwned();
    const ids = selectedOwned().map((input) => input.value);
    try {
      if (ids.length) localStorage.setItem("pbc-owned-pals", JSON.stringify(ids));
      else localStorage.removeItem("pbc-owned-pals");
    } catch {
      if (ownedFeedback) ownedFeedback.textContent = "This change is available in this tab only. Your browser could not save it.";
    }
  };

  const addOwned = () => {
    const pal = resolvePal(ownedSearch?.value);
    const checkbox = pal && ownedInputs.find((input) => input.value === pal.id);
    if (!pal || !checkbox) {
      if (ownedFeedback) ownedFeedback.textContent = "Choose a breedable Pal from the suggestions first.";
      ownedSearch?.focus();
      return;
    }
    const wasSelected = checkbox.checked;
    checkbox.checked = true;
    if (ownedSearch) ownedSearch.value = "";
    if (ownedFeedback) ownedFeedback.textContent = wasSelected ? `${pal.name} is already in your Palbox.` : `${pal.name} added to your Palbox.`;
    if (!wasSelected) saveOwned();
    ownedSearch?.focus();
  };

  addOwnedButton?.addEventListener("click", addOwned);
  ownedSearch?.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    addOwned();
  });
  ownedInputs.forEach((input) => input.addEventListener("change", saveOwned));
  ownedSummary?.addEventListener("click", (event) => {
    const button = event.target.closest("[data-remove-owned]");
    if (!button) return;
    const checkbox = ownedInputs.find((input) => input.value === button.dataset.removeOwned);
    if (checkbox) checkbox.checked = false;
    const pal = palsById.get(button.dataset.removeOwned);
    if (ownedFeedback && pal) ownedFeedback.textContent = `${pal.name} removed from your Palbox.`;
    saveOwned();
  });
  refreshOwned();
  const render = () => {
    const targetInput = form.elements.namedItem("target");
    const target = resolvePal(targetInput.value);
    if (!target) {
      const reason = "Enter a target Pal name or Paldeck number from the suggestions.";
      track("use", { mode: "chain", reason });
      return renderError(output, reason);
    }
    const owned = selectedOwned().map((input) => input.value);
    if (!owned.length) {
      const reason = "Add at least one Pal you already own before building a chain.";
      track("use", { mode: "chain", target: target.slug, reason });
      return renderError(output, reason);
    }
    const constraints = {
      excludeLegendary: form.elements.namedItem("excludeLegendary").checked,
      excludeUnavailable: form.elements.namedItem("excludeUnavailable").checked
    };
    updateQuery({ target: target.slug, excludeLegendary: constraints.excludeLegendary ? "1" : "", excludeUnavailable: constraints.excludeUnavailable ? "1" : "" });
    const result = findShortestChain({ ownedIds: owned, targetId: target.id, constraints, pals: dataset.pals, combinations: combinations() });
    renderChainResult(output, target, result);
  };
  form.addEventListener("submit", (event) => { event.preventDefault(); render(); });
  if (params.has("target")) {
    const target = sharedPal(params, "target");
    if (!target) renderError(output, "This shared target is not available in the active dataset.", "Invalid shared URL");
    else setPalInput(form.elements.namedItem("target"), target);
    form.elements.namedItem("excludeLegendary").checked = params.get("excludeLegendary") === "1";
    form.elements.namedItem("excludeUnavailable").checked = params.get("excludeUnavailable") === "1";
  }
  document.querySelector("[data-clear-owned]")?.addEventListener("click", () => {
    ownedInputs.forEach((input) => { input.checked = false; });
    if (ownedSearch) ownedSearch.value = "";
    if (ownedFeedback) ownedFeedback.textContent = "Your Palbox is empty. Add at least one starting Pal.";
    saveOwned();
  });
}

async function start() {
  if (!document.querySelector("[data-parents-form], [data-target-select], [data-one-parent], [data-chain-form]")) return;
  const params = new URLSearchParams(location.search);
  // Home target URLs use the existing reverse lookup without changing All Combos.
  const targetTemplate = document.querySelector("#home-target-template");
  if (targetTemplate && params.get("mode") === "target") {
    document.querySelector("[data-parents-form]").replaceWith(targetTemplate.content.cloneNode(true));
    const parentsTab = document.querySelector("[data-home-parents-tab]");
    const targetTab = document.querySelector("[data-home-target-tab]");
    parentsTab.classList.remove("active");
    parentsTab.removeAttribute("aria-current");
    targetTab.classList.add("active");
    targetTab.setAttribute("aria-current", "page");
  }
  // Do not allow native GET submission to expose owned IDs while data loads.
  document.querySelector("[data-chain-form]")?.addEventListener("submit", (event) => event.preventDefault());
  try {
    const response = await fetch(datasetUrl, { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    dataset = await response.json();
    palsById = new Map(dataset.pals.map((pal) => [pal.id, pal]));
    buildLookup();
    initParentsCalculator(params); initTargetLookup(params); initOneParent(params); initChain(params);
  } catch (error) {
    document.querySelectorAll("[data-result], [data-target-result], [data-one-result], [data-chain-result]").forEach((output) => {
      output.innerHTML = `<p class="result-label">Dataset unavailable</p><h3>No result calculated</h3><p>The breeding data could not be loaded. ${escapeHtml(error.message)}</p>`;
    });
  }
}

document.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-share-result]");
  if (!button) return;
  const feedback = button.parentElement?.querySelector("[data-share-feedback]");
  try {
    await navigator.clipboard.writeText(location.href);
    if (feedback) feedback.textContent = "Link copied";
  } catch {
    if (feedback) feedback.textContent = "Copy failed — copy the URL from your address bar";
  }
});

start();
