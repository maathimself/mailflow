import { useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from '../store/index.js';
import { avatarImageCandidates } from '../utils/senderAvatar.js';

const imageStyle = {
  position: 'absolute', inset: 0,
  width: '100%', height: '100%', objectFit: 'cover',
};

export default function SenderAvatarImage({ email, hasContactPhoto, bimiMessageId, cacheOnly = false }) {
  const revision = useStore(state => state.bimiRevision);
  const latestRevision = useRef(revision);
  latestRevision.current = revision;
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

  useEffect(() => { setFailed(new Set()); }, [email, hasContactPhoto, gravatarAvatars, loaded, enabled, layout, bimiMessageId]);

  useEffect(() => {
    const bimi = candidates.find(candidate => candidate.kind === 'bimi');
    if (bimi) setFailed(current => { const next = new Set(current); next.delete(bimi.src); return next; });
  }, [revision, candidates]);

  const active = candidates.find(candidate => !failed.has(candidate.src));
  if (!active) return null;
  // Favicons are commonly alpha-transparent PNGs; back them with an opaque
  // themed surface so the initial letter and sender colour don't bleed through.
  const style = active.kind === 'favicon' || active.kind === 'bimi'
    ? { ...imageStyle, background: 'var(--bg-elevated)' }
    : imageStyle;
  return (
    <img
      key={active.kind === 'bimi' ? `${active.src}:${revision}` : active.src}
      src={active.src}
      alt=""
      loading="lazy"
      decoding="async"
      style={style}
      onError={() => { if (active.kind !== 'bimi' || revision === latestRevision.current) setFailed(current => new Set(current).add(active.src)); }}
    />
  );
}
