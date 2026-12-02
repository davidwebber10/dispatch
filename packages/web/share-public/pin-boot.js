// The first script of the share page (a classic script, before the app's module). A share link can
// carry its PIN in the fragment: /<id>#pin=K7Q2M4XP (owner request 2026-12-02). A browser never sends
// the fragment to a server. This removes the pin= part from the address bar at once, on every path,
// and leaves the PIN in memory for the app, which takes it once (src/share/linkPin.ts). Other fragment
// parts (the hosted relay key k=) stay. Limit: replaceState does not erase an entry the browser already
// wrote to its global history or synced, and a link wrapper (mail scanners, SafeLinks) can see the
// fragment. End link is the only revoke.
(function () {
  try {
    var hash = location.hash.charAt(0) === '#' ? location.hash.slice(1) : location.hash;
    if (!hash) return;
    var parts = hash.split('&');
    var pin = null;
    var rest = [];
    for (var i = 0; i < parts.length; i++) {
      if (parts[i].indexOf('pin=') === 0) { if (pin === null) pin = parts[i].slice(4); }
      else if (parts[i]) rest.push(parts[i]);
    }
    if (pin === null) return;
    var url = new URL(location.href);
    url.hash = rest.length ? '#' + rest.join('&') : '';
    try { history.replaceState(history.state, '', url.href); } catch (e) { /* the app strips it again */ }
    window.__lookwithLinkPin = pin;
  } catch (e) { /* never break the page */ }
})();
