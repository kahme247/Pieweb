// Floating-menu placement: pure helpers, unit-tested.
//
// A menu prefers to open below its trigger (6px gap). When it would run
// past the viewport bottom it flips above the trigger; when it would run
// past the right edge it shifts left. The caller re-measures the real
// menu after render (its height is content-dependent) and applies the
// returned top/left. If the menu is taller than the viewport even flipped,
// top is pinned to the margin and the .menu max-height + scroll takes over.
export function clampMenuRect({ trigger, width, height, viewport, gap = 6, margin = 8, align = 'left' }) {
  const vw = viewport.width;
  const vh = viewport.height;
  let top = trigger.bottom + gap;
  if (top + height > vh - margin) {
    const above = trigger.top - height - gap;
    top = above >= margin ? above : margin;
  }
  // 'left': the menu's left edge sits on the trigger's left edge (sidebar
  // menus). 'right': the menu's right edge sits on the trigger's right
  // edge (the pane header ⋯ at the pane's right edge).
  let left = align === 'right' ? trigger.right - width : trigger.left;
  if (left + width > vw - margin) left = vw - width - margin;
  if (left < margin) left = margin;
  return { top, left };
}

// Horizontal placement for a composer popover opening upward from its
// trigger: left edge on the trigger, clamped so the popover stays inside
// the composer wrap (its containing block). `width` is the popover's
// nominal width, capped to the wrap first.
export function clampPopoverLeft({ triggerLeft, wrapWidth, width, margin = 8 }) {
  const w = Math.min(width, Math.max(120, wrapWidth - margin * 2));
  return Math.max(margin, Math.min(triggerLeft, wrapWidth - w - margin));
}
