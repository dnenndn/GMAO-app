// Assigning an intervenant to one planned line of an OT (ot_ressources_fonction), with the desktop's rules
// (ot_ordonnancement_employe.cs): the person has the line's function and cost type, is not deleted, and the line
// is not full. Stricter than the desktop on one point: the desktop only looks at whether a start or an end falls
// inside another slot; here any real overlap is refused (a slot that ends exactly when this one starts is fine).
const same = (a, b) => String(a == null ? '' : a).trim().toLowerCase() === String(b == null ? '' : b).trim().toLowerCase();

// line = { id_fonction, type_cout, nbre_requis, debut: Date, fin: Date }, person = { id_fonction, type_cout, deleted },
// existing = people already on the line, openSlots = the person's other slots. Returns the French reason, or null.
function checkAssignment(line, person, existing, openSlots) {
  if (person.deleted) return 'Cet intervenant a été supprimé.';
  if (Number(person.id_fonction) !== Number(line.id_fonction)) return "Cet intervenant n'a pas la fonction demandée.";
  if (!same(person.type_cout, line.type_cout)) return "Le type de coût de l'intervenant ne correspond pas à la ligne.";
  if (existing.length >= Number(line.nbre_requis)) return 'Le nombre requis d\'intervenants est atteint pour cette ligne.';
  if (openSlots.some((s) => s.debut < line.fin && s.fin > line.debut)) return 'Cet intervenant est déjà affecté sur un créneau qui chevauche celui-ci.';
  return null;
}

module.exports = { checkAssignment };
