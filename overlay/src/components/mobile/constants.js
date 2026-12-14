/**
 * Fork, web client only. The phone layout applies where upstream's `SidebarProvider` turns its nav menu into an
 * off-canvas sheet, so the two always agree. `mobile.css` repeats the width in its media queries (CSS cannot read
 * this), and `__tests__/mobileSelectors.test.js` checks they still match upstream's.
 */
export const MOBILE_MAX_WIDTH_PX = 768;

export const MOBILE_QUERY = `(max-width: ${MOBILE_MAX_WIDTH_PX}px)`;
