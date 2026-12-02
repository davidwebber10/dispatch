import { useEffect, useState } from 'react';
import { ArrowRight, Check, Copy, GithubLogo } from '@phosphor-icons/react';
import { PRESENCE_COLORS, SHARE_ID_RE } from './protocol';
import { PointerGlyph } from './presence';
import { useViewerTheme } from './theme';

// The relay's home page. Generic: every Dispatch owner runs their own relay on their own domain, so
// the page names the place by location.host and nothing else. Calm on purpose: one screen, the host
// name, one line, the code field, and one slow pointer as the only touch of the product.

export const REPO_URL = 'https://github.com/davidwebber10/dispatch';
export const DEPLOY_COMMAND = './bin/dispatch share-server deploy --domain <your-domain>';

/** A share id from a pasted link ("https://x.y/abcdefgh2345") or a bare 12-character code; else null. */
export function shareIdFrom(input: string): string | null {
  const t = input.trim().toLowerCase();
  if (SHARE_ID_RE.test(t)) return t;
  const m = /(?:^|\/)([a-z2-7]{12})(?:[/?#]|$)/.exec(t);
  return m ? m[1] : null;
}

function JoinField() {
  const [value, setValue] = useState('');
  const [error, setError] = useState(false);
  const go = () => {
    const id = shareIdFrom(value);
    if (!id) { setError(true); return; }
    window.location.assign(`/${id}`);
  };
  return (
    <form className="splash-join" onSubmit={(e) => { e.preventDefault(); go(); }}>
      <label htmlFor="splash-link" className="splash-join__label">Have a link? Enter the code</label>
      <div className="splash-join__row">
        <input id="splash-link" className="splash-join__input" placeholder="The link or its 12-character code" value={value}
          aria-invalid={error || undefined} aria-describedby={error ? 'splash-link-error' : undefined}
          onChange={(e) => { setValue(e.target.value); setError(false); }} autoComplete="off" autoCapitalize="none" spellCheck={false} />
        <button type="submit" className="splash-join__go" aria-label="Open the share"><ArrowRight size={18} weight="bold" /></button>
      </div>
      {error && <div id="splash-link-error" className="splash-join__error" role="alert">That is not a share link. A code has 12 letters and digits.</div>}
    </form>
  );
}

function CopyCommand() {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard.writeText(DEPLOY_COMMAND); setCopied(true); setTimeout(() => setCopied(false), 1600); } catch { /* no clipboard */ }
  };
  return (
    <span className="splash-cmd">
      <code>{DEPLOY_COMMAND}</code>
      <button type="button" className="splash-cmd__copy" onClick={() => void copy()} aria-label={copied ? 'Copied' : 'Copy the command'}>
        {copied ? <Check size={13} weight="bold" /> : <Copy size={13} />}
      </button>
    </span>
  );
}

export function Splash() {
  useViewerTheme();
  const host = typeof location !== 'undefined' ? location.host : '';
  useEffect(() => { if (host) document.title = host; }, [host]);
  return (
    <div className="splash">
      <main className="splash-main">
        <div className="splash-hero">
          {/* The one touch of the product: someone's pointer, drifting slowly. Still under reduced motion. */}
          <div className="splash-title">
            <h1 className="splash-host">{host}</h1>
            <div className="splash-pointer" aria-hidden="true">
              <div className="splash-pointer__drift"><PointerGlyph color={PRESENCE_COLORS[7]} name="Mia" /></div>
            </div>
          </div>
          <p className="splash-lead">Look over someone's shoulder while their agent works.</p>
          <JoinField />
        </div>
        <p className="splash-how">
          How it works: the owner shares a Dispatch thread and sends you a link and a PIN. You watch it live, point at things, and send messages they approve.
        </p>
      </main>
      <footer className="splash-footer">
        <span>Private by design: no accounts, no tracking. Links need a PIN.</span>
        <span className="splash-footer__own">
          Run your own: <CopyCommand />
          <a href={REPO_URL} target="_blank" rel="noopener noreferrer"><GithubLogo size={13} />GitHub</a>
        </span>
      </footer>
    </div>
  );
}
