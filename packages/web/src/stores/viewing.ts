import { create } from 'zustand';

/** The terminal the user is looking at RIGHT NOW (null when none — e.g. mobile
 *  thread list, dispatch tab, blurred app). Feeds presence reports so the server
 *  skips alerting only the device already watching the resolving thread.
 *  `chat` is true while Chat's composer is on the screen (4.22.0): the daemon then
 *  holds the "Chat replied" notification for every device (design 6.2 rule 1). */
export const useViewing = create<{ id: string | null; set: (id: string | null) => void; chat: boolean; setChat: (on: boolean) => void }>((set) => ({
  id: null,
  set: (id) => set({ id }),
  chat: false,
  setChat: (on) => set({ chat: on }),
}));
