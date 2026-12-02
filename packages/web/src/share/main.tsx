import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
// The app's own fonts and tokens, so the viewer looks like Dispatch (no app stores, no api client).
import './styles';
import { shareIdFromPath } from './api';
import { takeLinkPin } from './linkPin';
import { takeLinkKey } from './linkKey';
import { ShareApp } from './ShareApp';
import { Splash } from './Splash';

// The relay serves this page for every path that is not /api (single-page fallback): `/<share id>`
// is a share, everything else is the home page.
const id = shareIdFromPath(location.pathname);
// A link with `#pin=` skips the PIN step; `#k=` is the share's end-to-end key (protocol 2). pin-boot.js already
// cleared both from the address bar; take each once, before any request.
const linkPin = takeLinkPin();
const linkKey = takeLinkKey();
createRoot(document.getElementById('root')!).render(
  <StrictMode>{id ? <ShareApp id={id} linkPin={linkPin} linkKey={linkKey} /> : <Splash />}</StrictMode>,
);
