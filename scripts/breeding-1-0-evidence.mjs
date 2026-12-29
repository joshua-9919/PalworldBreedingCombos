import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(import.meta.url);
const root = resolve(dirname(here), '..');
const contentPath = 'content/breeding-1-0-checks.json';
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
const slugify = value => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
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

// These are supported proof obligations, not assertions about an unseen upstream file.
// A reviewed citation has {claim, path, sha256, firstLine, lastLine}; sha256 is
// the full file digest including the sha256: prefix. Never accept a URL or a flag
// alone. eligibility also binds {internalName, field, value} to the raw roster.
// specialTable adds {arrayPath: string[], columns: {parentA, parentB, genderA,
// genderB, child}} mapping actual source columns to InternalName / gender values.
const obligations = {
  ordinaryRule: ['nearest-to-arithmetic-mean', 'ordinary formula and rounding rule for an integral mean'],
  eligibility: ['ordinary-child-eligibility', 'ordinary candidate eligibility rule and a qualifying raw roster field'],
  specialTable: ['complete-special-combinations', 'complete original exception table with parent, gender and child columns'],
  specialPriority: ['special-before-ordinary', 'rule giving the exact exception table priority over the ordinary formula']
};

function readPinned(directory, path, checksum) {
  requireFact(typeof path === 'string' && path.split('/').every(part => /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(part)), 'SOURCE_PATH_INVALID: expected a relative checkout path');
  requireFact(/^sha256:[a-f0-9]{64}$/.test(checksum), `SOURCE_CHECKSUM_REQUIRED: ${path}`);
  let bytes;
  try { bytes = readFileSync(resolve(directory, path)); }
  catch (error) { throw new Error(`SOURCE_UNAVAILABLE: ${commit}/${path} (${error.code || 'read error'})`); }
  requireFact(sha(bytes) === checksum, `SOURCE_CHECKSUM_MISMATCH: ${commit}/${path}`);
  return bytes.toString('utf8');
}

function readRules(directory, evidence) {
  const citations = {};
  let exceptions;
  for (const [key, [claim]] of Object.entries(obligations)) {
    const spec = evidence[key];
    requireFact(spec.claim === claim, `RULE_CLAIM_INVALID: ${key} requires ${claim}`);
    const text = readPinned(directory, spec.path, spec.sha256);
    const { firstLine, lastLine } = spec;
    const lines = text.split('\n');
    requireFact(Number.isSafeInteger(firstLine) && Number.isSafeInteger(lastLine) && firstLine > 0 && lastLine >= firstLine && lastLine <= lines.length && lines.slice(firstLine - 1, lastLine).some(line => line.trim()), `RULE_LOCATION_INVALID: ${key}`);
    citations[key] = { claim, url: `${upstream}${commit}/${spec.path}#L${firstLine}-L${lastLine}`, checksum: spec.sha256 };
    if (key !== 'specialTable') {
      requireFact(!['PalCalc.Model/breeding.json', 'PalCalc.Model/db.json'].includes(spec.path), `RULE_SOURCE_INVALID: ${key} requires a rule source, not the normalized lookup inputs`);
      continue;
    }
    requireFact(Array.isArray(spec.arrayPath) && spec.arrayPath.every(validText) && !(spec.path === 'PalCalc.Model/breeding.json' && spec.arrayPath[0] === 'Breeding'), 'SPECIAL_TABLE_INVALID: the unified Breeding array is not an exception index');
    const table = spec.arrayPath.reduce((node, field) => node && Object.hasOwn(node, field) ? node[field] : undefined, JSON.parse(text));
    const columns = ['parentA', 'parentB', 'genderA', 'genderB', 'child'];
    const names = columns.map(key => spec.columns?.[key]);
    requireFact(Array.isArray(table) && table.length > 0 && names.every(validText) && new Set(names).size === names.length, 'SPECIAL_TABLE_INVALID: original array and five distinct source columns required');
    exceptions = table.map((row, index) => {
      const record = Object.fromEntries(columns.map(field => [field, row?.[spec.columns[field]]]));
      requireFact(Object.values(record).every(validText) && [record.genderA, record.genderB].every(gender => ['WILDCARD', 'MALE', 'FEMALE'].includes(gender)), `SPECIAL_RECORD_INVALID: row ${index}`);
      return { ...record, index };
    });
    citations[key].arrayPath = spec.arrayPath;
  }
  return { citations, exceptions };
}

function rawPal(roster, identity, power) {
  const pal = one(roster, entry => validText(entry?.InternalName) && slugify(entry.InternalName) === identity.id, `raw roster ${identity.id}`);
  requireFact(pal.Name === identity.name && `${pal.Id?.PalDexNo}${pal.Id?.IsVariant ? 'B' : ''}` === identity.paldexNo && validPower(pal.BreedingPower) && pal.BreedingPower === power, `RAW_ROSTER_MISMATCH: ${identity.id}`);
  const base = slugify(pal.Name);
  const slug = roster.filter(entry => entry.Name === pal.Name).length > 1 ? `${base}-${identity.id}` : base;
  requireFact(slug === identity.slug, `RAW_SLUG_MISMATCH: ${identity.id}`);
  return pal;
}

function independentlyCheck(kind, pair, roster, rawRows, rules, eligibility) {
  const { requiredInputs, decoded, lookup } = pair;
  const first = rawPal(roster, requiredInputs.parentA, decoded.parentAPower);
  const second = rawPal(roster, requiredInputs.parentB, decoded.parentBPower);
  const key = pairKey(first.InternalName, second.InternalName);
  const exceptions = rules.exceptions.filter(row => pairKey(row.parentA, row.parentB) === key);
  let expected;
  let calculation;
  if (kind === 'ordinary') {
    requireFact(exceptions.length === 0, 'ORDINARY_EXCEPTION_CONFLICT: pair occurs in the original special table');
    const sum = first.BreedingPower + second.BreedingPower;
    requireFact(Number.isSafeInteger(sum) && sum % 2 === 0, 'ROUNDING_EVIDENCE_REQUIRED: choose a pair with a safely representable whole-number mean');
    const mean = sum / 2;
    // A unique minimum over the entire upstream roster is also unique over any
    // eligible subset containing it. Never confuse breedable with eligibility.
    requireFact(roster.every(pal => validText(pal?.InternalName) && validPower(pal.BreedingPower)), 'RANKS_INCOMPLETE: cannot establish a unique closest candidate');
    const distance = Math.min(...roster.map(pal => Math.abs(pal.BreedingPower - mean)));
    const winner = one(roster, pal => Math.abs(pal.BreedingPower - mean) === distance, 'TIE_EVIDENCE_REQUIRED: unique nearest upstream candidate');
    requireFact(eligibility.internalName === winner.InternalName && validText(eligibility.field) && !['Name', 'InternalName', 'BreedingPower'].includes(eligibility.field) && Object.hasOwn(winner, eligibility.field) && ['boolean', 'number', 'string'].includes(typeof eligibility.value) && winner[eligibility.field] === eligibility.value, 'ELIGIBILITY_UNPROVEN: cited qualifying field must match the independently selected child');
    expected = winner.InternalName;
    calculation = { method: 'unique-nearest-eligible', mean, distance, unit: decoded.unit, rounding: 'not needed', tie: false, eligibleField: eligibility.field, eligibleValue: eligibility.value };
  } else {
    const record = one(exceptions, () => true, 'SPECIAL_RECORD_REQUIRED: exact original parent pair');
    requireFact(record.genderA === 'WILDCARD' && record.genderB === 'WILDCARD', 'SPECIAL_GENDER_MISMATCH: unrestricted original record required');
    expected = record.child;
    calculation = { method: 'original-special-record', record: { ...record } };
  }
  // Compare the independently selected result with both the raw unified row and
  // the launch row. Neither row participates in choosing the expected child.
  const original = one(rawRows, row => pairKey(row?.Parent1InternalName, row?.Parent2InternalName) === key, `raw Breeding ${key}`);
  requireFact(original.Parent1Gender === 'WILDCARD' && original.Parent2Gender === 'WILDCARD' && original.ChildInternalName === expected, `RAW_PAIR_MISMATCH: ${kind} expected ${expected}`);
  const observed = rawPal(roster, lookup.child, decoded.childPower);
  requireFact(observed.InternalName === expected && slugify(expected) === lookup.child.id, `PRODUCTION_PAIR_MISMATCH: ${kind} expected ${expected}, found ${observed.InternalName}`);
  return { ...pair, kind, expected: { internalName: expected, id: slugify(expected) }, calculation, href: `/?${new URLSearchParams(pair.query)}#calculator` };
}

// Generator API: pass the already loaded dataset. Only ok && publishable exposes
// recipes and hrefs. audit.observations contains unclassified table facts only.
export function buildBreedingEvidence(dataset, { palcalcRoot = process.env.PALCALC_ROOT } = {}) {
  const diagnostics = [];
  const audit = {};
  const blocked = () => ({ ok: false, publishable: false, diagnostics, audit });
  try {
    const content = json(contentPath);
    Object.assign(audit, verifyEdition(dataset, content));
    const ordinary = projectPair(dataset, content.checks?.ordinary?.parents);
    const special = projectPair(dataset, content.checks?.special?.parents);
    requireFact(pairKey(ordinary.lookup.parentAId, ordinary.lookup.parentBId) !== pairKey(special.lookup.parentAId, special.lookup.parentBId), 'DUPLICATE_CHECK: two distinct candidate pairs required');
    audit.rankSample = verifySamples(ordinary, content.checks.ordinary.rankSample);
    audit.observations = [ordinary, special];
    for (const [key, [, description]] of Object.entries(obligations)) {
      if (!content.evidence?.[key]) diagnostics.push(`RULE_EVIDENCE_MISSING: ${contentPath}#evidence.${key}: ${description} at ${commit}`);
    }
    if (!palcalcRoot) {
      diagnostics.push(`SOURCE_ACCESS_REQUIRED: set PALCALC_ROOT to a local checkout of tylercamp/palcalc@${commit} containing PalCalc.Model/db.json, PalCalc.Model/breeding.json and the reviewed rule and exception sources`);
      return blocked();
    }
    const raw = {};
    for (const [key, source] of Object.entries(audit.sources)) {
      try {
        raw[key] = JSON.parse(readPinned(palcalcRoot, source.path, source.checksum))[source.table];
        const count = key === 'roster' ? 299 : 44851;
        requireFact(Array.isArray(raw[key]) && raw[key].length === count, `RAW_TABLE_INVALID: ${source.path}#${source.table} expected ${count} records`);
      } catch (error) { diagnostics.push(error.message); }
    }
    if (diagnostics.length) return blocked();
    const rules = readRules(palcalcRoot, content.evidence);
    const verifiedOrdinary = independentlyCheck('ordinary', ordinary, raw.roster, raw.pairings, rules, content.evidence.eligibility);
    const verifiedSpecial = independentlyCheck('special', special, raw.roster, raw.pairings, rules, content.evidence.eligibility);
    return {
      ok: true, publishable: true, manifest: audit.manifest, approval: audit.approval,
      sources: audit.sources, rankSample: audit.rankSample, rules: rules.citations,
      recipes: { ordinary: verifiedOrdinary, special: verifiedSpecial }
    };
  } catch (error) {
    diagnostics.push(error.message);
    return blocked();
  }
}

export function loadBreedingEvidence(datasetPath = process.env.DATASET_PATH || resolve(root, 'data/launch/dataset.json'), options) {
  try {
    const dataset = JSON.parse(readFileSync(resolve(datasetPath), 'utf8'));
    return buildBreedingEvidence(dataset, options);
  } catch (error) {
    return { ok: false, publishable: false, diagnostics: [`DATASET_UNAVAILABLE: ${datasetPath} (${error.code || 'invalid JSON'})`], audit: {} };
  }
}

if (process.argv[1] && resolve(process.argv[1]) === here) {
  const result = loadBreedingEvidence(process.argv[2]);
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}
