import { useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from '../store/index.js';
import { avatarImageCandidates } from '../utils/senderAvatar.js';

const imageStyle = {
  position: 'absolute', inset: 0,
  width: '100%', height: '100%', objectFit: 'cover',
};

export default function SenderAvatarImage({ email, hasContactPhoto, bimiMessageId, cacheOnly = false }) {
  const revision = useStore(state => state.bimiRevision);
  const latestRevision = useRef(revision ?? 0);
  latestRevision.current = revision ?? 0;
  const loadedSrc = useRef(null);
  const activeSrc = useRef(null);
  const [attempt, setAttempt] = useState(revision ?? 0);
  const layout = useStore(state => state.layout);
  const loaded = useStore(state => state.senderFaviconsLoaded);
  const enabled = useStore(state => state.senderFavicons);
  const gravatarAvatars = useStore(state => state.gravatarAvatars);
  const candidates = useMemo(() => avatarImageCandidates({
    email,
    bimiMessageId: layout === 'gmail' ? bimiMessageId : null,
    hasContactPhoto,
    gravatarAvatars,
    senderFavicons: loaded && enabled,
    cacheOnly: layout === 'gmail' && cacheOnly,
  }), [email, hasContactPhoto, gravatarAvatars, loaded, enabled, layout, bimiMessageId, cacheOnly]);
  const [failed, setFailed] = useState(() => new Set());

  useEffect(() => { loadedSrc.current = null; setFailed(new Set()); }, [email, hasContactPhoto, gravatarAvatars, loaded, enabled, layout, bimiMessageId]);

  useEffect(() => {
    const bimi = candidates.find(candidate => candidate.kind === 'bimi');
    if (bimi && !loadedSrc.current) {
      setAttempt(revision ?? 0);
      setFailed(current => { const next = new Set(current); next.delete(bimi.src); return next; });
    }
  }, [revision, candidates]);

  const active = candidates.find(candidate => !failed.has(candidate.src));
  const src = active?.kind === 'bimi' ? `${active.src}?revision=${attempt}` : active?.src;
  activeSrc.current = src;
  if (!active) return null;
  const currentAttempt = () => activeSrc.current === src &&
    (active.kind !== 'bimi' || loadedSrc.current === src || attempt === latestRevision.current);
  // Favicons are commonly alpha-transparent PNGs; back them with an opaque
  // themed surface so the initial letter and sender colour don't bleed through.
  const style = active.kind === 'favicon' || active.kind === 'bimi'
    ? { ...imageStyle, background: 'var(--bg-elevated)' }
    : imageStyle;
  return (
    <img
      key={src}
      src={src}
      alt=""
      loading="lazy"
      decoding="async"
      style={style}
      onLoad={() => { if (currentAttempt() && (active.kind === 'bimi' || active.kind === 'contact')) loadedSrc.current = src; }}
      onError={() => { if (currentAttempt()) setFailed(current => new Set(current).add(active.src)); }}
    />
  );
}
