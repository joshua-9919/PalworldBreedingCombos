import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { buildParentPairs } from '../src/pair-engine.js';

const here = fileURLToPath(import.meta.url);
const root = resolve(dirname(here), '..');
const contentPath = 'content/breeding-1-0-checks.json';
const launchPath = 'data/launch/dataset.json';
const approvalPath = 'data/approvals/owner-dataset-update-2026-10-04.json';
const ledgerPath = 'data/source-ledger/palcalc-v1.22.0.candidate.json';
const commit = '8566b9addf72e62bc424c59293afd97eacb038ec';
const release = 'v1.22.0';
const version = 'palcalc-v28-v1.22.0-owner-approved-20261004';
const upstream = 'https://github.com/tylercamp/palcalc/blob/';
const sha = bytes => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const json = path => JSON.parse(readFileSync(resolve(root, path), 'utf8'));
const validText = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 160;
const validPower = value => Number.isSafeInteger(value) && value >= 0;
const validId = value => validText(value) && /^[a-z0-9][a-z0-9-]*$/.test(value);
const normalize = value => String(value).trim().toLowerCase();
const pairKey = (a, b) => [a, b].sort().join(':');

function requireFact(condition, message) {
  if (!condition) throw new Error(message);
}

function one(rows, predicate, label) {
  requireFact(Array.isArray(rows), `${label}: array required`);
  const matches = rows.filter(predicate);
  requireFact(matches.length === 1, `${label}: expected one record, found ${matches.length}`);
  return matches[0];
}

function identity(pal, label) {
  requireFact(validId(pal?.id) && validId(pal.slug) && validText(pal.name) && validText(pal.paldexNo), `${label}: missing or invalid identity, slug, name or Paldeck identifier`);
  return { id: pal.id, slug: pal.slug, name: pal.name, paldexNo: pal.paldexNo };
}

// A diagnostic observation, never a classification or a publishable example.
// The fixture-only fallback mirrors the browser's synthetic table adapter.
export function projectPair(dataset, parents) {
  requireFact(Array.isArray(dataset?.pals), 'DATASET_INVALID: pals required');
  requireFact(Array.isArray(parents) && parents.length === 2 && parents.every(validText), 'PARENTS_REQUIRED: two exact roster names required');
  const fixture = dataset.manifest?.environment === 'fixture';
  const selected = parents.map((name, index) => {
    const label = `parent${index === 0 ? 'A' : 'B'}`;
    const pal = one(dataset.pals, entry => entry?.name === name, `${label} ${name}`);
    identity(pal, label);
    requireFact(pal.breedable === true, `${label}: unbreedable or unknown breedability`);
    requireFact(validPower(pal.breedingPower), `${label}: missing or invalid breedingPower`);
    return pal;
  });
  const [a, b] = selected.map(pal => pal.id).sort();
  requireFact(a !== b, 'DISTINCT_PARENTS_REQUIRED: same-species shortcut is not a recipe check');
  const synthetic = fixture && dataset.combinations === undefined;
  const rows = synthetic ? dataset.specialCombinations : dataset.combinations;
  const row = one(rows, entry => entry && ((entry.parentAId === a && entry.parentBId === b) || (entry.parentAId === b && entry.parentBId === a)), `combinations ${a} + ${b}`);
  requireFact(row.parentAId === a && row.parentBId === b && validId(row.childId), 'PAIR_INVALID: canonical parent order and childId required');
  requireFact(synthetic || (row.parentAGender === 'WILDCARD' && row.parentBGender === 'WILDCARD'), 'GENDER_DEPENDENT: this check requires a single unrestricted pair');
  requireFact(row.verificationStatus === (fixture ? 'fixture' : 'verified'), 'PAIR_UNVERIFIED: invalid combination verification status');
  const child = one(dataset.pals, entry => entry?.id === row.childId, `child ${row.childId}`);
  const childIdentity = identity(child, 'child');
  requireFact(child.breedable === true && validPower(child.breedingPower), 'CHILD_INVALID: missing breedability or breedingPower');
  for (const pal of [...selected, child]) {
    requireFact(fixture ? pal.verificationStatus === 'fixture' : ['derived', 'verified'].includes(pal.verificationStatus), 'PAL_UNVERIFIED: roster record not accepted');
    one(dataset.pals, entry => entry?.id === pal.id, `id ${pal.id}`);
    // Both the shared slug and the prefilled display text must resolve to this Pal.
    for (const key of [pal.slug, `${pal.paldexNo} · ${pal.name}`]) {
      const hit = one(dataset.pals, entry => {
        requireFact(Array.isArray(entry?.aliases), 'DATASET_INVALID: aliases required');
        return [entry.id, entry.slug, entry.name, entry.paldexNo, `${entry.paldexNo} · ${entry.name}`, ...entry.aliases]
          .some(value => normalize(value) === normalize(key));
      }, `calculator key ${key}`);
      requireFact(hit.id === pal.id, `QUERY_COLLISION: ${key}`);
    }
  }
  return {
    requiredInputs: { parentA: identity(selected[0], 'parentA'), parentB: identity(selected[1], 'parentB') },
    decoded: { parentAPower: selected[0].breedingPower, parentBPower: selected[1].breedingPower, childPower: child.breedingPower, unit: 'breeding-power points' },
    query: { mode: 'parents', parentA: selected[0].slug, parentB: selected[1].slug },
    lookup: { parentAId: a, parentBId: b, parentAGender: synthetic ? 'WILDCARD' : row.parentAGender, parentBGender: synthetic ? 'WILDCARD' : row.parentBGender, child: childIdentity, verificationStatus: row.verificationStatus }
  };
}

function verifyEdition(dataset, content) {
  const m = dataset?.manifest;
  requireFact(m, 'DATASET_INVALID: manifest required');
  requireFact(m.environment !== 'fixture' && m.verificationStatus !== 'fixture', 'FIXTURE_FORBIDDEN: synthetic records cannot establish production evidence');
  requireFact(m.environment === 'launch' && m.contractVersion === '1.0.0' && m.verificationStatus === 'verified', 'PROVENANCE_GATE: verified launch manifest required');
  requireFact(m.gameVersion === '1.0' && m.datasetVersion === version, `VERSION_MISMATCH: expected Palworld 1.0 / ${version}`);
  requireFact(validText(m.generatedAt) && Number.isFinite(Date.parse(m.generatedAt)), 'MANIFEST_INVALID: generatedAt required');
  for (const [field, count] of Object.entries({ pals: 300, combinations: 44851, specialCombinations: 0 })) {
    requireFact(Array.isArray(dataset[field]) && dataset[field].length === count && m.recordCounts?.[field] === count, `COUNT_MISMATCH: ${field} must contain ${count} records`);
  }
  const edition = content.edition;
  requireFact(content.schemaVersion === 1 && edition?.gameVersion === m.gameVersion && edition.datasetVersion === version && edition.release === release && edition.commit === commit && edition.approval === approvalPath && edition.ledger === ledgerPath, 'CONTENT_EDITION_MISMATCH: check the pinned edition and review files');
  const approval = json(approvalPath);
  const ledger = json(ledgerPath);
  requireFact(approval.approvalVersion === '1.0.0' && approval.approvedAt === '2026-10-04T16:30:00Z' && approval.updateScope?.basis?.includes(`to ${release}`) && approval.updateScope?.ownerInstruction?.includes(release), `APPROVAL_MISMATCH: ${approvalPath}`);
  requireFact(ledger.datasetVersion === 'palcalc-v28-v1.22.0' && ledger.review?.status === 'verified' && ledger.review.reviewer?.includes(approvalPath) && ledger.transform?.script === 'scripts/import-palcalc.mjs', `LEDGER_MISMATCH: ${ledgerPath}`);
  const source = id => one(ledger.sources, entry => entry.sourceId === id, `ledger ${id}`);
  const sources = {};
  const revisions = [`tylercamp/palcalc@${release}`];
  for (const [key, id, file, table, prefix] of [
    ['roster', 'palcalc-db-v1-22-0', 'PalCalc.Model/db.json', 'Pals', 'db'],
    ['pairings', 'palcalc-breeding-v1-22-0', 'PalCalc.Model/breeding.json', 'Breeding', 'breeding']
  ]) {
    const entry = source(id);
    const spec = content.sources?.[key];
    requireFact(spec?.sourceId === id && spec.path === file && spec.table === table && entry.locator === `${upstream}${release}/${file}` && entry.revision === `${release} (commit ${commit})` && /^sha256:[a-f0-9]{64}$/.test(entry.checksum), `SOURCE_MISMATCH: ${id} locator, table, revision or checksum`);
    revisions.push(`${prefix}-${entry.checksum}`);
    sources[key] = { sourceId: id, url: `${upstream}${commit}/${file}`, path: file, table, checksum: entry.checksum };
  }
  for (const [id, file, prefix] of [
    ['astralym-reviewed-overlay', 'data/verification/palworld-1.0-overrides.json', 'overrides'],
    ['legacy-name-aliases', 'data/verification/legacy-name-aliases.json', 'legacy-aliases']
  ]) {
    const entry = source(id);
    requireFact(entry.locator === file && entry.revision === '1.0.0' && sha(readFileSync(resolve(root, file))) === entry.checksum, `OVERLAY_MISMATCH: ${file}`);
    revisions.push(`${prefix}-${entry.checksum}`);
  }
  requireFact(m.sourceRevision === revisions.join(';'), 'SOURCE_REVISION_MISMATCH: importer revision and all four ledger checksums required');
  const overlay = json('data/verification/palworld-1.0-overrides.json');
  const astralym = one(dataset.pals, pal => pal?.id === 'worldtreedragon', 'Astralym overlay');
  const original = one(overlay.pals, pal => pal.id === astralym.id, 'Astralym override record');
  requireFact(['name', 'slug', 'paldexNo', 'breedingPower', 'breedable'].every(field => astralym[field] === original[field]), 'OVERLAY_MISMATCH: Astralym roster correction');
  return {
    manifest: { gameVersion: m.gameVersion, datasetVersion: m.datasetVersion, generatedAt: m.generatedAt, sourceRevision: m.sourceRevision, verificationStatus: m.verificationStatus, environment: m.environment },
    approval: { path: approvalPath, approvedAt: approval.approvedAt, ledger: ledgerPath, release, commit }, sources
  };
}

function verifySamples(pair, sampleId) {
  const samples = json('data/verification/cross-source-samples.json');
  requireFact(sampleId === 'palworld-tools-build-24088745', 'RANK_SAMPLE_MISSING: expected the reviewed build 24088745 sample');
  const sample = one(samples.sources, source => source.sourceId === sampleId, 'rank sample');
  for (const field of ['parentA', 'parentB']) {
    const pal = pair.requiredInputs[field];
    const row = one(sample.assertions, entry => entry.name === pal.name && entry.paldexNo === pal.paldexNo, `rank sample ${pal.name}`);
    requireFact(validPower(row.breedingPower) && row.breedingPower === pair.decoded[`${field}Power`], `RANK_MISMATCH: ${pal.name}`);
  }
  return { sourceId: sampleId, url: sample.url, scope: 'parent breeding powers only' };
}

// Start from an editorial target, not an assumed parent pair from another
// edition. Only a single non-circular, unrestricted launch record qualifies.
// The forward lookup below must independently reproduce the named target.
function selectSpecialFact(dataset, spec) {
  requireFact(Array.isArray(spec?.targetNames) && spec.targetNames.length > 0
    && spec.targetNames.every(validText) && spec.firstPairCount === 1,
    'SPECIAL_EVIDENCE_MISSING: named targets and a single first pair required');
  for (const name of spec.targetNames) {
    const target = dataset.pals.find(pal => pal.name === name);
    if (!target) continue;
    const rows = dataset.combinations.filter(row => row.childId === target.id
      && row.parentAId !== target.id && row.parentBId !== target.id && row.parentAId !== row.parentBId);
    if (rows.length !== spec.firstPairCount) continue;
    const [row] = rows;
    if (row.parentAGender !== 'WILDCARD' || row.parentBGender !== 'WILDCARD') continue;
    requireFact(row.verificationStatus === 'verified', `SPECIAL_UNVERIFIED: ${name}`);
    const parents = [row.parentAId, row.parentBId].map(id =>
      one(dataset.pals, pal => pal.id === id, `special parent ${id}`).name);
    return { parents, child: name };
  }
  throw new Error('SPECIAL_PAIR_MISSING: no named target has one unrestricted first-hatch record in the pinned table');
}

// Resolve the expected child by name before checking the public reverse engine.
// Neither lookup reconstructs a breeding formula or an exception index.
function independentlyCheck(kind, pair, dataset, fact) {
  const { requiredInputs, decoded, lookup } = pair;
  const names = [requiredInputs.parentA.name, requiredInputs.parentB.name];
  requireFact(isDeepStrictEqual(fact?.parents, names) && validText(fact.child), `RECIPE_EVIDENCE_MISSING: ${kind} requires two pinned parents and a child`);
  const expected = one(dataset.pals, pal => pal.name === fact.child, `${kind} expected child`);
  identity(expected, `${kind} expected child`);
  requireFact(expected.breedable === true && validPower(expected.breedingPower), `EXPECTED_CHILD_INVALID: ${kind}`);
  requireFact(![lookup.parentAId, lookup.parentBId].includes(expected.id), `CIRCULAR_RECIPE: ${kind}`);
  const reverse = buildParentPairs({ targetId: expected.id, pals: dataset.pals, combinations: dataset.combinations });
  const key = pairKey(requiredInputs.parentA.id, requiredInputs.parentB.id);
  const record = one(reverse, row => pairKey(row.parentAId, row.parentBId) === key, `${kind} reverse lookup for ${fact.child}`);
  requireFact(record.verificationStatus === 'verified' && record.parentAGender === 'WILDCARD' && record.parentBGender === 'WILDCARD', `REVERSE_RECORD_INVALID: ${kind}`);
  requireFact(record.childId === expected.id && lookup.child.id === expected.id && lookup.child.name === fact.child, `PRODUCTION_PAIR_MISMATCH: ${kind} expected ${fact.child}, found ${lookup.child.name}`);

  // Count distinct species pairs, not gender rows or self-pair shortcuts.
  // This is an observable property of the table, not an exception flag.
  const firstPairs = new Set();
  for (const row of reverse) {
    if (row.parentAId === expected.id || row.parentBId === expected.id || row.parentAId === row.parentBId) continue;
    requireFact(row.verificationStatus === 'verified' && row.parentA?.breedable === true && row.parentB?.breedable === true, `REVERSE_ROSTER_INVALID: ${kind}`);
    firstPairs.add(pairKey(row.parentAId, row.parentBId));
  }
  requireFact(firstPairs.has(key), `FIRST_PAIR_MISSING: ${kind}`);
  const calculation = { method: 'verified-pair-lookup', firstPairCount: firstPairs.size };
  if (kind === 'ordinary') {
    const powers = [decoded.parentAPower, decoded.parentBPower];
    requireFact(isDeepStrictEqual(fact.parentPowers, powers) && validPower(fact.mean), 'POWER_EVIDENCE_MISSING: expected the reviewed parent powers and mean');
    const sum = powers[0] + powers[1];
    requireFact(Number.isSafeInteger(sum) && sum % 2 === 0 && sum / 2 === fact.mean, 'MEAN_MISMATCH: expected the independently checked whole-number average');
    Object.assign(calculation, { mean: sum / 2, distance: Math.abs(decoded.childPower - fact.mean), unit: decoded.unit });
  }
  return { ...pair, kind, expected: identity(expected, 'expected child'), calculation, href: `/?${new URLSearchParams(pair.query)}#calculator` };
}

// Generator API: pass the already loaded dataset. Only ok && publishable exposes
// recipes and hrefs. audit.observations contains unclassified table facts only.
export function buildBreedingEvidence(dataset) {
  const diagnostics = [];
  const audit = {};
  const blocked = () => ({ ok: false, publishable: false, diagnostics, audit });
  try {
    const content = json(contentPath);
    Object.assign(audit, verifyEdition(dataset, content));
    requireFact(content.evidence?.dataset === launchPath, `EVIDENCE_PATH_MISMATCH: expected ${launchPath}`);
    const pinned = json(launchPath);
    requireFact(isDeepStrictEqual(dataset, pinned), `LAUNCH_DATA_MISMATCH: supplied records differ from ${launchPath}`);
    const specialFact = selectSpecialFact(pinned, content.evidence.special);
    const ordinary = projectPair(dataset, content.checks?.ordinary?.parents);
    const special = projectPair(dataset, specialFact.parents);
    requireFact(pairKey(ordinary.lookup.parentAId, ordinary.lookup.parentBId) !== pairKey(special.lookup.parentAId, special.lookup.parentBId), 'DUPLICATE_CHECK: two distinct candidate pairs required');
    audit.rankSample = verifySamples(ordinary, content.checks.ordinary.rankSample);
    audit.observations = [ordinary, special];
    const verifiedOrdinary = independentlyCheck('ordinary', ordinary, pinned, content.evidence.ordinary);
    const verifiedSpecial = independentlyCheck('special', special, pinned, specialFact);
    requireFact(verifiedOrdinary.calculation.firstPairCount > 1
      && verifiedSpecial.calculation.firstPairCount === content.evidence.special.firstPairCount,
      'RECIPE_CONTRAST_MISMATCH: expected multiple ordinary first pairs and one special first pair');
    requireFact(verifiedOrdinary.expected.id !== verifiedSpecial.expected.id, 'DUPLICATE_CHILD: the examples must produce different offspring');
    return {
      ok: true, publishable: true, manifest: audit.manifest, approval: audit.approval,
      sources: audit.sources, rankSample: audit.rankSample,
      recipes: { ordinary: verifiedOrdinary, special: verifiedSpecial }
    };
  } catch (error) {
    diagnostics.push(error.message);
    return blocked();
  }
}

export function loadBreedingEvidence(datasetPath = resolve(root, launchPath)) {
  try {
    const dataset = JSON.parse(readFileSync(resolve(datasetPath), 'utf8'));
    return buildBreedingEvidence(dataset);
  } catch (error) {
    return { ok: false, publishable: false, diagnostics: [`DATASET_UNAVAILABLE: ${datasetPath} (${error.code || 'invalid JSON'})`], audit: {} };
  }
}

if (process.argv[1] && resolve(process.argv[1]) === here) {
  const result = loadBreedingEvidence(process.argv[2]);
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}
