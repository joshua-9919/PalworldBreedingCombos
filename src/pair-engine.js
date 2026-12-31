// The table is keyed by sorted IDs. Project records back into input order by
// moving each ID and its gender together, never by assigning a gender to a slot.
export function findOffspring(parentAId, parentBId, { palsById, combinations, specialCombinations = [] }) {
  const parentA = palsById.get(parentAId);
  const parentB = palsById.get(parentBId);
  if (!parentA || !parentB) return { ok: false, message: "Enter a Pal name or Paldeck number from the suggestions." };
  if (!parentA.breedable || !parentB.breedable) return { ok: false, message: "One selected Pal is marked unbreedable in this dataset." };
  if (parentAId === parentBId) return { ok: true, child: parentA, rule: "same-species", verification: parentA.verificationStatus };
  const [a, b] = [parentAId, parentBId].sort();
  const matches = combinations.filter((row) => row.parentAId === a && row.parentBId === b);
  const genders = ["WILDCARD", "MALE", "FEMALE"];
  if (!matches.length || matches.some((row) => !palsById.has(row.childId)
    || !genders.includes(row.parentAGender) || !genders.includes(row.parentBGender))) {
    return { ok: false, message: "No validated result exists for this pair in the active dataset." };
  }
  const match = matches[0];
  if (matches.length === 1 && match.parentAGender === "WILDCARD" && match.parentBGender === "WILDCARD") {
    const special = specialCombinations.some((row) => row.childId === match.childId
      && ((row.parentAId === a && row.parentBId === b) || (row.parentAId === b && row.parentBId === a)));
    return { ok: true, child: palsById.get(match.childId), rule: special ? "special combination" : "versioned lookup", verification: match.verificationStatus };
  }
  const choices = matches.map((row) => row.parentAId === parentAId ? { ...row } : {
    ...row, parentAId: row.parentBId, parentAGender: row.parentBGender,
    parentBId: row.parentAId, parentBGender: row.parentAGender
  });
  return { ok: true, choices, rule: "gender-dependent", verification: match.verificationStatus };
}

export function buildParentPairs({ targetId, pals, combinations }) {
  const palsById = new Map(pals.map((pal) => [pal.id, pal]));
  const target = palsById.get(targetId);
  if (!target) return [];
  const pairs = combinations.filter((combo) => combo.childId === targetId)
    .map((combo) => ({ ...combo, parentA: palsById.get(combo.parentAId), parentB: palsById.get(combo.parentBId) }));
  if (target?.breedable && !pairs.some((pair) => pair.parentAId === targetId && pair.parentBId === targetId)) {
    pairs.unshift({
      parentAId: targetId,
      parentAGender: "WILDCARD",
      parentBId: targetId,
      parentBGender: "WILDCARD",
      childId: targetId,
      verificationStatus: target.verificationStatus,
      parentA: target,
      parentB: target
    });
  }
  return pairs;
}
