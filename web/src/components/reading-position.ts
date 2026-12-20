import { useRef } from "react";

// Keep only offsets in this window. A reader at the end follows new messages.
const positions = new Map<string, number>();

export function useReadingPosition(key: string) {
  const offset = useRef(positions.get(key));
  return {
    restoring: offset.current !== undefined,
    restore(pane: HTMLElement) {
      if (offset.current === undefined) return false;
      pane.scrollTop = offset.current;
      offset.current = undefined;
      return true;
    },
    save(pane: HTMLElement, following: boolean) {
      if (offset.current !== undefined || !pane.clientHeight) return;
      positions.delete(key);
      if (!following) positions.set(key, pane.scrollTop);
      if (positions.size > 100) positions.delete(positions.keys().next().value!);
    }
  };
}
