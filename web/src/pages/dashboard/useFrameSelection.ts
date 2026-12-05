import { useState } from 'react';
import type { FrameSelection } from '../../api';
import type { FrameCommand } from './frame';

/**
 * Selecting part of the dashboard (what it is and where it comes from), and
 * the commands the page sends its frame: clear the selection, widen it, draw
 * a picture of the page.
 */
export function useFrameSelection() {
  const [selecting, setSelecting] = useState(false);
  const [selection, setSelection] = useState<FrameSelection | null>(null);
  const [command, setCommand] = useState<FrameCommand | null>(null);
  /** Sends a message to the frame on screen. */
  const tell = (msg: Record<string, unknown>) => setCommand((c) => ({ seq: (c?.seq ?? 0) + 1, msg }));
  /** Drops the selection, here and in the frame. */
  const clear = () => {
    setSelection(null);
    tell({ type: 'select-clear' });
  };
  return { selecting, setSelecting, selection, setSelection, command, tell, clear };
}
