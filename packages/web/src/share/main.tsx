import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
// The app's own fonts and tokens, so the viewer looks like Dispatch (no app stores, no api client).
import './styles';
import { shareIdFromPath } from './api';
import { takeLinkPin } from './linkPin';
import { ShareApp } from './ShareApp';
import { Splash } from './Splash';

// The relay serves this page for every path that is not /api (single-page fallback): `/<share id>`
// is a share, everything else is the home page.
const id = shareIdFromPath(location.pathname);
// A link with `#pin=` skips the PIN step. pin-boot.js already cleared it; take it once, before any request.
const linkPin = takeLinkPin();
createRoot(document.getElementById('root')!).render(
  <StrictMode>{id ? <ShareApp id={id} linkPin={id ? linkPin : null} /> : <Splash />}</StrictMode>,
);
