import { useEffect, useRef, useState } from 'react';

interface Props {
  tab: { data: ArrayBuffer; ext: string; name: string } | null;
}

/** Reel mode: the open tab's bass part as an animated vertical video (reel.html). Solo, like Practice. */
export function Reel({ tab }: Props) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.source === frame.current?.contentWindow && e.data === 'reel-ready') setReady(true);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  useEffect(() => {
    if (ready && tab) frame.current?.contentWindow?.postMessage(tab, location.origin);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, tab?.data]);

  if (!tab) return <p className="muted reel-empty">Open a tab in the Library first, then come back to turn it into a video.</p>;
  return <iframe ref={frame} className="reel" src="/reel.html" title="Reel: animated bass tab" allow="autoplay" />;
}
