import { useCallback, useState } from 'react';
import { loadFollow, saveFollow } from './scroll';
import './follow.css';

/** The viewer's "follow the owner's scroll" choice, remembered in this browser. Off by default. */
export function useFollowSetting(): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState(loadFollow);
  const set = useCallback((v: boolean) => { saveFollow(v); setOn(v); }, []);
  return [on, set];
}

/** "David Webber" -> "David"; the label stays short in the settings menu. */
export function firstName(name: string | null | undefined): string | null {
  const n = (name ?? '').trim().split(/\s+/)[0];
  return n || null;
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
