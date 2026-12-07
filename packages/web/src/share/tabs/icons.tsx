import {
  Bell, BookOpen, ChartBar, ChatsCircle, CheckCircle, ClipboardText, Code, FileText, Folder, Image, Info, Lightbulb, Link,
  ListChecks, Note, SquaresFour, Star, Table, Terminal, Tray, type Icon,
} from '@phosphor-icons/react';
import type { TabIcon } from '../protocol';

/** The Phosphor icon of each name a tab may use (protocol.ts TAB_ICONS). */
const ICONS: Record<TabIcon, Icon> = {
  tray: Tray, folder: Folder, 'file-text': FileText, 'list-checks': ListChecks, note: Note, link: Link, code: Code, image: Image,
  table: Table, 'chart-bar': ChartBar, terminal: Terminal, info: Info, star: Star, lightbulb: Lightbulb, bell: Bell,
  'check-circle': CheckCircle, 'clipboard-text': ClipboardText, 'book-open': BookOpen, 'squares-four': SquaresFour,
};

export function TabIconOf({ name, size = 15 }: { name: TabIcon | 'thread'; size?: number }) {
  const C = name === 'thread' ? ChatsCircle : ICONS[name] ?? SquaresFour;
  return <C size={size} aria-hidden />;
}
