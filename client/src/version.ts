/**
 * A phone that keeps the app open keeps running the code it loaded, however old. On the home screen
 * (where nothing is being recorded) the app looks at the page the server has now, and loads it if it differs.
 */
declare const __XDAB_VERSION__: string;
/** Which build this is, e.g. v23-Dec-16:15 (Gulf time of the build). */
export const VERSION = typeof __XDAB_VERSION__ === 'string' ? __XDAB_VERSION__ : 'dev';

/** A small label in the top left corner of every screen, the full-screen camera included. */
export function showVersion() {
  const el = document.createElement('div');
  el.className = 'version';
  el.textContent = VERSION;
  document.body.append(el);
}

let checkedAt = 0;

const scriptOf = (html: string) => /<script[^>]+src="([^"]+)"/.exec(html)?.[1] ?? '';

export async function loadNewerVersion(busy: () => boolean = () => false) {
  if (Date.now() - checkedAt < 60_000) return;
  checkedAt = Date.now();
  try {
    const mine = [...document.scripts].map((s) => s.getAttribute('src') ?? '').find((s) => s.includes('/assets/'));
    if (!mine) return; // not a built copy
    const res = await fetch(`/?v=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) return;
    const theirs = scriptOf(await res.text());
    // Reload once per newer version at most, in case the page itself is cached somewhere on the way.
    if (busy()) { checkedAt = 0; return; } // a video is on its way to the Drive: do not cut it off
    if (theirs && theirs !== mine && sessionStorage.getItem('xdab.reloaded') !== theirs) {
      sessionStorage.setItem('xdab.reloaded', theirs);
      location.reload();
    }
  } catch { /* offline: carry on with what is loaded */ }
}
