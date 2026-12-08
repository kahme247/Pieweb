// Sidebar bottom "··· More" menu — pure model of the shared actions.
// Every item here must map to a view the app actually has, so the menu
// never offers a dead button.
// Navigation only: the appearance toggles that used to live here moved to
// Settings with the sidebar Appearance block — the client settings store
// (settings-store.svelte.js) is the live appearance system and Settings is
// its only UI now, so the menu no longer needs a settings snapshot.
export const MORE_MENU_IDS = [
  'settings', 'pi', 'extensions', 'packages', 'terminal'
];

// Returns [{ id, label }] — no disabled / placeholder items: every id is
// handled by Sidebar.svelte's openMore() via onOpenView.
export function buildMoreMenuItems() {
  return [
    { id: 'settings', label: 'Settings' },
    { id: 'pi', label: 'Pi panel' },
    { id: 'extensions', label: 'Extensions' },
    { id: 'packages', label: 'Pi Packages' },
    { id: 'terminal', label: 'Terminal' }
  ];
}
