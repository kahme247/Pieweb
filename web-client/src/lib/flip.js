// Deck reflow FLIP math, in the shared 120ms-ease motion family. Pure, no DOM:
// given a pane's rect before a layout change and its rect after, return the
// invert transform that makes it appear at the old geometry, or null when
// nothing visibly moved. The caller plays the transform back to identity
// over 120ms ease; grid layout itself is never touched.
export function flipInvert(prev, next) {
  if (!prev || !next || !next.width || !next.height) return null;
  const dx = prev.left - next.left;
  const dy = prev.top - next.top;
  const sx = prev.width / next.width;
  const sy = prev.height / next.height;
  if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5 && Math.abs(sx - 1) < 0.001 && Math.abs(sy - 1) < 0.001) return null;
  return { dx, dy, sx, sy };
}

export function flipTransform({ dx, dy, sx, sy }) {
  return `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`;
}

// Motion is allowed only when neither the app setting nor the OS asks for
// reduced motion. FLIP must skip entirely under reduce — applying
// the invert transform and relying on `transition: none` to kill the play
// would still flash the pane at its old geometry for a frame.
export function motionAllowed({ reduceMotionSetting, osPrefersReduced }) {
  return reduceMotionSetting !== true && !osPrefersReduced;
}
