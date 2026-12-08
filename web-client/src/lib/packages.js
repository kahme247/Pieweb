// Pure helpers for the Packages page, extracted from
// Packages.svelte so the filter/chip behaviour is unit-testable.
export const PACKAGE_CATEGORIES = ['All', 'Extensions', 'Skills', 'Prompts'];

// Installed-tab filtering: free-text query over name + description, plus a
// category pill. Category strings come from the server as e.g. "skill",
// "skill · prompt", "extension", or "package" (no capabilities) — a pill
// matches when the category string contains the kind. Unknown pill values
// match nothing (fail closed, never show an unfiltered row as a match).
export function filterPackages(installed, filter, category) {
  const q = (filter || '').trim().toLowerCase();
  return (installed || []).filter((p) => {
    const matchesQ = !q || `${p.name || ''} ${p.description || ''}`.toLowerCase().includes(q);
    const cat = (p.category || '').toLowerCase();
    const matchesCat = category === 'All'
      || (category === 'Extensions' && cat.includes('extension'))
      || (category === 'Skills' && cat.includes('skill'))
      || (category === 'Prompts' && cat.includes('prompt'));
    return matchesQ && matchesCat;
  });
}
