/**
 * A phone that keeps the app open keeps running the code it loaded, however old. On the home screen
 * (where nothing is being recorded) the app looks at the page the server has now, and loads it if it differs.
 */
let checkedAt = 0;

const scriptOf = (html: string) => /<script[^>]+src="([^"]+)"/.exec(html)?.[1] ?? '';

export async function loadNewerVersion() {
  if (Date.now() - checkedAt < 60_000) return;
  checkedAt = Date.now();
  try {
    const mine = [...document.scripts].map((s) => s.getAttribute('src') ?? '').find((s) => s.includes('/assets/'));
    if (!mine) return; // not a built copy
    const res = await fetch(`/?v=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) return;
    const theirs = scriptOf(await res.text());
    // Reload once per newer version at most, in case the page itself is cached somewhere on the way.
    if (theirs && theirs !== mine && sessionStorage.getItem('xdab.reloaded') !== theirs) {
      sessionStorage.setItem('xdab.reloaded', theirs);
      location.reload();
    }
  } catch { /* offline: carry on with what is loaded */ }
}
