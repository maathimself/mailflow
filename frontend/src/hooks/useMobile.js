import { useEffect, useState } from 'react';

export function useMobile() {
  const [isMobile, setIsMobile] = useState(() => window.innerWidth < 768);
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 767px)');
    const handler = (e) => setIsMobile(e.matches);
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);
  return isMobile;
}

// True when the primary pointer is a finger (#873): iPads report it at every window width, so
// the message list can use touch rows (swipe actions, no drag-and-drop) while keeping the
// desktop layout. Deliberately `pointer`, not `any-pointer`: a touchscreen laptop driven by a
// mouse reports a fine primary pointer and keeps drag-to-folder.
const COARSE_QUERY = '(pointer: coarse)';

export function useCoarsePointer() {
  const [coarse, setCoarse] = useState(() => !!window.matchMedia?.(COARSE_QUERY).matches);
  useEffect(() => {
    const mq = window.matchMedia?.(COARSE_QUERY);
    if (!mq) return undefined;
    const handler = (e) => setCoarse(e.matches);
    setCoarse(mq.matches);
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);
  return coarse;
}
