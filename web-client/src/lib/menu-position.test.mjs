import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { clampMenuRect, clampPopoverLeft } from './menu-position.js';

const VP = { width: 1440, height: 900 };

describe('clampMenuRect', () => {
  it('opens below the trigger when there is room', () => {
    const r = clampMenuRect({ trigger: { top: 100, bottom: 128, left: 8 }, width: 204, height: 234, viewport: VP });
    assert.equal(r.top, 134);
    assert.equal(r.left, 8);
  });

  it('flips above the trigger near the viewport bottom (session menu)', () => {
    // 11-item session menu (~400px) from a row at y 700: below would end at 1106.
    const r = clampMenuRect({ trigger: { top: 700, bottom: 730, left: 30 }, width: 220, height: 400, viewport: VP });
    assert.equal(r.top, 700 - 400 - 6);
    assert.equal(r.left, 30);
  });

  it('pins to the top margin when the menu is taller than the viewport', () => {
    const r = clampMenuRect({ trigger: { top: 68, bottom: 96, left: 8 }, width: 204, height: 800, viewport: { width: 1440, height: 500 } });
    assert.equal(r.top, 8);
  });

  it('shifts left when the menu would run past the right edge', () => {
    const r = clampMenuRect({ trigger: { top: 200, bottom: 228, left: 1300 }, width: 204, height: 150, viewport: VP });
    assert.equal(r.left, 1440 - 204 - 8);
    assert.equal(r.top, 234);
  });

  it('never goes left of the margin', () => {
    const r = clampMenuRect({ trigger: { top: 200, bottom: 228, left: 1300 }, width: 2000, height: 150, viewport: VP });
    assert.equal(r.left, 8);
  });

  it('flips the pane menu above a low pane header', () => {
    const r = clampMenuRect({ trigger: { top: 460, bottom: 488, left: 1200 }, width: 204, height: 157, viewport: { width: 1440, height: 500 } });
    assert.equal(r.top, 460 - 157 - 6);
  });

  it("right-aligns the pane menu to its trigger's right edge", () => {
    const r = clampMenuRect({ trigger: { top: 0, bottom: 28, left: 818, right: 842 }, width: 204, height: 157, viewport: VP, align: 'right' });
    assert.equal(r.left, 842 - 204);
    assert.equal(r.top, 34);
  });

  it('right-aligned menu still shifts left at the viewport edge', () => {
    const r = clampMenuRect({ trigger: { top: 0, bottom: 28, left: 1412, right: 1436 }, width: 204, height: 157, viewport: VP, align: 'right' });
    assert.equal(r.left, 1440 - 204 - 8);
  });
});

describe('clampPopoverLeft', () => {
  it('aligns the popover left edge to its trigger', () => {
    assert.equal(clampPopoverLeft({ triggerLeft: 191, wrapWidth: 590, width: 290 }), 191);
  });

  it('shifts left when the popover would overflow the wrap (tools, 380px)', () => {
    // Trigger at 225 in a 590px pane: 225 + 380 > 590, so clamp to 590 - 380 - 8.
    assert.equal(clampPopoverLeft({ triggerLeft: 225, wrapWidth: 590, width: 380 }), 202);
  });

  it('caps a wide popover to a narrow pane (model picker in a 6-pane deck)', () => {
    // 420px picker in a 393px pane: width caps to 377, left clamps to the margin.
    assert.equal(clampPopoverLeft({ triggerLeft: 84, wrapWidth: 393, width: 420 }), 8);
  });

  it('never goes left of the margin', () => {
    assert.equal(clampPopoverLeft({ triggerLeft: 2, wrapWidth: 590, width: 320 }), 8);
  });
});
