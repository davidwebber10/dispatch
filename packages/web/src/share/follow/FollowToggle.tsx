import { useCallback, useState } from 'react';
import { loadFollow, saveFollow } from './scroll';
import './follow.css';

/** The viewer's "follow the owner's scroll" choice, remembered in this browser. Off by default. */
export function useFollowSetting(): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState(loadFollow);
  const set = useCallback((v: boolean) => { saveFollow(v); setOn(v); }, []);
  return [on, set];
}

/** "David Webber" -> "David"; the label stays short in the share bar. */
export function firstName(name: string | null | undefined): string | null {
  const n = (name ?? '').trim().split(/\s+/)[0];
  return n || null;
}

/** The checkbox in the viewer's share bar: "Follow David's scroll". */
export function FollowToggle({ ownerName, on, onChange }: { ownerName: string | null | undefined; on: boolean; onChange: (on: boolean) => void }) {
  const first = firstName(ownerName);
  const label = first ? `Follow ${first}'s scroll` : "Follow the owner's scroll";
  return (
    <label className="share-follow" title={on ? 'Your view goes where the owner scrolls. Scroll yourself or untick to stop.' : 'Go where the owner scrolls.'}>
      <input type="checkbox" className="share-follow__box" checked={on} onChange={(e) => onChange(e.target.checked)} />
      <span className="share-follow__text">{label}</span>
    </label>
  );
}

/** The quiet line after the viewer scrolled away while following. */
export function FollowStopped({ onFollow }: { onFollow: () => void }) {
  return (
    <div className="share-offline share-offline--quiet share-follow-stopped" role="status">
      Stopped following.
      <button type="button" className="share-link-btn share-follow-stopped__again" onClick={onFollow}>Follow again</button>
    </div>
  );
}
