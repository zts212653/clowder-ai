import { Screen, Session } from '../Session';

export interface Panel {
  screen: () => Screen;
  widthVp: () => number;
  heightVp: () => number;
  tab: () => number;
  choosing: () => boolean;
  fileNotice: () => string;
  simulator: () => boolean;
  messagesVersion: () => number;
  choose: (sandbox: boolean) => void;
  followChat: () => void;
  selectTab: (index: number) => void;
  results: Scroller;
  session: Session;
}

export const INK: string = '#132F30';
export const SLATE: string = '#536B6C';
export const TEAL: string = '#146253';
export const PALE: string = '#E2F2EC';
export const PAPER: string = '#F4F6F4';
export const LINE: string = '#DBE4E0';
export const RUST: string = '#9D4428';
export const INDIGO: string = '#464895';
export const LILAC: string = '#EFEEFC';
