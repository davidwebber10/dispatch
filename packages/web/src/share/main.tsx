import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
// The app's own fonts and tokens, so the viewer looks like Dispatch (no app stores, no api client).
import '@fontsource/ibm-plex-sans/latin-400.css';
import '@fontsource/ibm-plex-sans/latin-500.css';
import '@fontsource/ibm-plex-sans/latin-600.css';
import '@fontsource/jetbrains-mono/latin-400.css';
import '../theme.css';
import './share.css';
import { shareIdFromPath } from './api';
import { ShareApp } from './ShareApp';
import { Splash } from './Splash';

// The relay serves this page for every path that is not /api (single-page fallback): `/<share id>`
// is a share, everything else is the home page.
const id = shareIdFromPath(location.pathname);
createRoot(document.getElementById('root')!).render(
  <StrictMode>{id ? <ShareApp id={id} /> : <Splash />}</StrictMode>,
);
