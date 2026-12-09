/*
 * Pure display/window matching helper for the UU Phase 0 probe.
 *
 * This file is loaded as a PDL console component before 02-uu-remote.js.
 * It deliberately has no DOM dependency so the exact matching logic can be
 * exercised by Node unit tests without booting the PDL shell.
 */
(function (root) {
  'use strict';

  function finite(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : undefined;
  }

  function normalizeBounds(value) {
    if (!value || typeof value !== 'object') return null;
    const left = finite(value.left);
    const top = finite(value.top);
    const width = finite(value.width);
    const height = finite(value.height);
    if (left === undefined || top === undefined || width === undefined || height === undefined) return null;
    if (width <= 0 || height <= 0) return null;
    return { left, top, width, height };
  }

  function contains(bounds, x, y) {
    return x >= bounds.left && x <= bounds.left + bounds.width && y >= bounds.top && y <= bounds.top + bounds.height;
  }

  function centerOf(windowInfo) {
    if (!windowInfo || typeof windowInfo !== 'object') return null;
    const screenX = finite(windowInfo.screenX) ?? 0;
    const screenY = finite(windowInfo.screenY) ?? 0;
    const outerWidth = finite(windowInfo.outerWidth) ?? finite(windowInfo.innerWidth) ?? 0;
    const outerHeight = finite(windowInfo.outerHeight) ?? finite(windowInfo.innerHeight) ?? 0;
    return {
      x: screenX + outerWidth / 2,
      y: screenY + outerHeight / 2,
    };
  }

  /**
   * Find the display containing the current window center.
   *
   * Logical bounds are matched first because Chromium exposes window/screen
   * coordinates in CSS pixels. Physical bounds are a compatibility fallback
   * for hosts that only return physical pixels; the display DPI scale is used
   * to translate the window center before checking containment.
   */
  function matchDisplayForWindow(displays, windowInfo) {
    const list = Array.isArray(displays) ? displays : [];
    const center = centerOf(windowInfo);
    if (!center) return null;

    for (const display of list) {
      if (!display || typeof display !== 'object') continue;
      const logical = normalizeBounds(display.logicalBounds);
      if (logical && contains(logical, center.x, center.y)) {
        return Object.assign({}, display, { matchedBy: 'logical' });
      }
    }

    for (const display of list) {
      if (!display || typeof display !== 'object') continue;
      const physical = normalizeBounds(display.physicalBounds);
      if (!physical) continue;
      const scale = finite(display.dpiScale);
      const effectiveScale = scale && scale > 0 ? scale : 1;
      if (contains(physical, center.x * effectiveScale, center.y * effectiveScale)) {
        return Object.assign({}, display, { matchedBy: 'physical' });
      }
    }

    return null;
  }

  function evaluateUuAutoTarget(snapshot, preferences = {}) {
    const matched =
      snapshot && snapshot.matchedDisplay && typeof snapshot.matchedDisplay === 'object'
        ? snapshot.matchedDisplay
        : null;
    const virtualDisplay = Boolean(
      matched && matched.attachedToDesktop === true && matched.isGameViewer === true,
    );
    if (!virtualDisplay) {
      return { active: false, targetRot: null, sessionKey: null, isGameViewer: false, direct: false };
    }

    const mode = preferences.autoRotateMode === 'phone-aspect' ? 'phone-aspect' : 'auto';
    const bounds = normalizeBounds(matched.physicalBounds) || normalizeBounds(matched.logicalBounds);
    const longEdge = bounds ? Math.max(bounds.width, bounds.height) : 0;
    const shortEdge = bounds ? Math.min(bounds.width, bounds.height) : 0;
    const aspectRatio = shortEdge > 0 ? longEdge / shortEdge : 0;
    // phone-aspect guards against rotating a UU virtual display that the PC user is
    // still driving. If any non-GameViewer display is attached (primary or secondary),
    // the PC desktop is still in play; only a UU-virtual-display-only session means the
    // phone is the operator and aspect no longer decides whether the session is mobile.
    const displays = Array.isArray(snapshot && snapshot.displays) ? snapshot.displays : [];
    const attached = displays.filter((item) => item && item.attachedToDesktop === true);
    const hasDesktopScreen =
      (snapshot && snapshot.hasAttachedDesktopDisplay === true) ||
      attached.some((item) => item.isGameViewer !== true);
    const virtualOnly = attached.length > 0 && !hasDesktopScreen;
    if (mode === 'phone-aspect' && aspectRatio < 1.9 && !virtualOnly) {
      return { active: false, targetRot: null, sessionKey: null, isGameViewer: true, direct: false };
    }

    const screen = snapshot && snapshot.screen && typeof snapshot.screen === 'object' ? snapshot.screen : {};
    const screenPortrait =
      Number(screen.height) > Number(screen.width) * 1.1 && Number(screen.width) >= 320;
    const orientation =
      matched && matched.orientation === 'portrait'
        ? 'portrait'
        : matched && matched.orientation === 'landscape'
          ? 'landscape'
          : screenPortrait
            ? 'portrait'
            : 'landscape';
    const preferred = preferences.lastLandscapeRot === 'cw' ? 'cw' : 'ccw';
    const targetRot = orientation === 'portrait' ? 'upright' : preferred;
    const deviceName = typeof matched.deviceName === 'string' ? matched.deviceName : 'gameviewer';
    return {
      active: true,
      targetRot,
      sessionKey: `${deviceName}:${orientation}:vdisp`,
      isGameViewer: true,
      direct: false,
      orientation,
      aspectRatio: Number(aspectRatio.toFixed(3)),
      mode,
    };
  }

  root.__CLOWDER_UU_DISPLAY_MATCH__ = Object.freeze({
    matchDisplayForWindow,
    evaluateUuAutoTarget,
  });
})(typeof globalThis !== 'undefined' ? globalThis : this);
