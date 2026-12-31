import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import assert from "node:assert/strict";
import { buildParentPairs, findOffspring } from "../src/pair-engine.js";

const datasetPath = process.argv[2];
if (!datasetPath) throw new Error("Usage: node scripts/check-pair-engine.mjs <candidate.json>");
const dataset = JSON.parse(await readFile(resolve(datasetPath), "utf8"));
const { pals, combinations, specialCombinations } = dataset;
const palsById = new Map(pals.map((pal) => [pal.id, pal]));
const named = (name) => {
  const matches = pals.filter((pal) => pal.name === name);
  assert.equal(matches.length, 1, `Expected one roster entry for ${name}`);
  return matches[0];
};
const direct = (a, b, rows = combinations) => findOffspring(a, b, { palsById, combinations: rows, specialCombinations });
const reverse = (targetId) => buildParentPairs({ targetId, pals, combinations });
const astralym = named("Astralym");
const pairs = reverse(astralym.id);
assert.ok(pairs.some((pair) => pair.parentAId === astralym.id && pair.parentBId === astralym.id && pair.childId === astralym.id),
  "Astralym same-species reverse lookup missing");
assert.equal(direct(astralym.id, astralym.id).child?.id, astralym.id);

const katress = named("Katress");
const wixen = named("Wixen");
// Read each gender from the column containing that species, independently of
// the calculator's input-order projection. Do not pin an inferred assignment.
const source = combinations.filter((row) => [row.parentAId, row.parentBId].includes(katress.id)
  && [row.parentAId, row.parentBId].includes(wixen.id));
assert.equal(source.length, 2, "Expected two Katress/Wixen records");
const original = structuredClone(source);
const genderFor = (row, id) => row.parentAId === id ? row.parentAGender : row.parentBId === id ? row.parentBGender : undefined;
assert.deepEqual(source.map((row) => `${genderFor(row, katress.id)}/${genderFor(row, wixen.id)}`).sort(), ["FEMALE/MALE", "MALE/FEMALE"]);
assert.deepEqual(source.map((row) => palsById.get(row.childId)?.name).sort(), ["Katress Ignis", "Wixen Noct"]);
for (const row of source) {
  assert.equal(row.verificationStatus, "verified");
  const matching = reverse(row.childId).filter((pair) => pair.parentAId === row.parentAId && pair.parentBId === row.parentBId);
  assert.equal(matching.length, 1, "Reverse lookup must identify exactly one assignment for this child");
  assert.equal(matching[0].parentAGender, row.parentAGender);
  assert.equal(matching[0].parentBGender, row.parentBGender);
  assert.equal(matching[0].parentA.id, row.parentAId);
  assert.equal(matching[0].parentB.id, row.parentBId);
}
for (const [a, b] of [[katress, wixen], [wixen, katress]]) {
  const result = direct(a.id, b.id);
  assert.ok(result.ok && !result.child, "A species-only lookup must not select a gender-dependent child");
  assert.equal(result.choices.length, source.length);
  for (const row of source) {
    const choice = result.choices.find((item) => item.childId === row.childId);
    assert.ok(choice, "Missing gender-dependent child");
    assert.equal(choice.parentAId, a.id);
    assert.equal(choice.parentAGender, genderFor(row, a.id));
    assert.equal(choice.parentBId, b.id);
    assert.equal(choice.parentBGender, genderFor(row, b.id));
  }
  const restricted = direct(a.id, b.id, [source[0]]);
  assert.ok(restricted.ok && !restricted.child && restricted.choices.length === 1,
    "A single restricted row must not become an unconditional prediction");
  for (const invalid of [undefined, "", "not-a-real-pal"]) {
    for (const failed of [direct(a.id, invalid), direct(invalid, b.id)]) {
      assert.ok(!failed.ok && !failed.child && !failed.choices, "Missing or unknown parent returned an offspring");
    }
  }
  assert.equal(direct(a.id, b.id, []).ok, false, "Missing pair must not fall back to an estimate");
  assert.equal(direct(a.id, b.id, [{ ...source[0], parentAGender: undefined }]).ok, false);
  assert.equal(direct(a.id, b.id, [{ ...source[0], childId: "not-a-real-pal" }]).ok, false);
}
assert.deepEqual(source, original, "Swapping parents mutated the source records");

const lamball = named("Lamball");
const nitewing = named("Nitewing");
const kelpsea = named("Kelpsea");
for (const [a, b] of [[lamball, nitewing], [nitewing, lamball]]) {
  const result = direct(a.id, b.id);
  assert.ok(result.ok && !result.choices && result.child?.id === kelpsea.id, "Ordinary pair changed with input order");
}
assert.deepEqual(reverse("not-a-real-pal"), []);
console.log(JSON.stringify({ status: "pass", target: astralym.name, parentPairs: pairs.length, sameSpecies: true,
  genderAssignments: source.length, inputOrders: 2, ordinaryChild: kelpsea.name }, null, 2));
