// The first script of the share page (a classic script, before the app's module). A share link carries the
// share's end-to-end key in the fragment, and can carry its PIN: /<id>#k=<key>&pin=K7Q2M4XP (protocol 2, owner
// request 2026-12-02). A browser never sends the fragment to a server. This removes the k= and pin= parts from
// the address bar at once, on every path, and leaves them in memory for the app, which takes each once
// (src/share/linkKey.ts, src/share/linkPin.ts). Other fragment parts stay. Limit: replaceState does not erase an
// entry the browser already wrote to its global history or synced, and a link wrapper (mail scanners, SafeLinks)
// can see the fragment. End link is the only revoke.
(function () {
  try {
    var hash = location.hash.charAt(0) === '#' ? location.hash.slice(1) : location.hash;
    if (!hash) return;
    var parts = hash.split('&');
    var pin = null;
    var key = null;
    var rest = [];
    for (var i = 0; i < parts.length; i++) {
      if (parts[i].indexOf('pin=') === 0) { if (pin === null) pin = parts[i].slice(4); }
      else if (parts[i].indexOf('k=') === 0) { if (key === null) key = parts[i].slice(2); }
      else if (parts[i]) rest.push(parts[i]);
    }
    if (pin === null && key === null) return;
    var url = new URL(location.href);
    url.hash = rest.length ? '#' + rest.join('&') : '';
    try { history.replaceState(history.state, '', url.href); } catch (e) { /* the app strips it again */ }
    if (pin !== null) window.__lookwithLinkPin = pin;
    if (key !== null) window.__lookwithLinkKey = key;
  } catch (e) { /* never break the page */ }
})();
