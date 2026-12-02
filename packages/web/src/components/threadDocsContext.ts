import { createContext, useContext } from 'react';
import type { DocChips } from './Markdown';

/**
 * Provided by a view; read by every <Markdown> under it (see Markdown). Absent: links still never
 * navigate the app, but no doc opens. `origin` names the doc viewer that shows the doc (none: Chat's).
 * No store here (2026-12-01): the share viewer page draws the owner's timeline and must not pull in
 * the project store or the daemon client (threadDocs.tsx has the chips that need them).
 */
export const ThreadDocsContext = createContext<DocChips | undefined>(undefined);
export const useThreadDocs = () => useContext(ThreadDocsContext);
