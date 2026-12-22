import { useEffect, useMemo, useState } from 'react';
import { useStore } from '../store/index.js';
import { avatarImageCandidates } from '../utils/senderAvatar.js';

const imageStyle = {
  position: 'absolute', inset: 0,
  width: '100%', height: '100%', objectFit: 'cover',
};

export default function SenderAvatarImage({ email, hasContactPhoto, messageId, accountId }) {
  const loaded = useStore(state => state.senderFaviconsLoaded);
  const enabled = useStore(state => state.senderFavicons);
  const gravatarAvatars = useStore(state => state.gravatarAvatars);
  const bimiLogos = useStore(state => !!accountId && state.accounts.some(a => a.id === accountId && a.bimi_logos === true));
  const bimiMessageId = bimiLogos ? messageId : undefined;
  const candidates = useMemo(() => avatarImageCandidates({
    email,
    hasContactPhoto,
    gravatarAvatars,
    senderFavicons: loaded && enabled,
    bimiMessageId,
    bimiAccount: bimiLogos,
  }), [email, hasContactPhoto, gravatarAvatars, loaded, enabled, bimiMessageId, bimiLogos]);
  const [failed, setFailed] = useState(() => new Set());

  useEffect(() => { setFailed(new Set()); }, [email, hasContactPhoto, gravatarAvatars, loaded, enabled, bimiMessageId, bimiLogos]);

  const active = candidates.find(candidate => !failed.has(candidate.src));
  if (!active) return null;
  // Favicons and brand logos are commonly alpha-transparent PNGs; back them with an opaque
  // themed surface so the initial letter and sender colour don't bleed through.
  const style = active.kind === 'favicon' || active.kind === 'bimi'
    ? { ...imageStyle, background: 'var(--bg-elevated)' }
    : imageStyle;
  return (
    <img
      key={active.src}
      src={active.src}
      alt=""
      loading="lazy"
      decoding="async"
      style={style}
      onError={() => setFailed(current => new Set(current).add(active.src))}
    />
  );
}
