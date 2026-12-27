import { useCallback, useEffect, useRef } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { REDHEAD_ORIGIN, redheadSrc } from '../lib/redheadSite';
import { writeOutboxCount } from '../lib/redheadOutboxCount';

export function RedHeadBackgroundSender({ client }: { client: MatrixClient }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const initialSrc = useRef(redheadSrc({ name: 'redhead' }));

  const sendToken = useCallback(() => {
    const token = client.getAccessToken();
    if (token) ref.current?.contentWindow?.postMessage({ type: 'rl:redhead-token', token }, REDHEAD_ORIGIN);
  }, [client]);

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.origin !== REDHEAD_ORIGIN || e.source !== ref.current?.contentWindow) return;
      const d = e.data as { type?: unknown; count?: unknown } | null;
      if (!d || typeof d !== 'object') return;
      if (d.type === 'rl:redhead-hello') sendToken();
      else if (d.type === 'rl:redhead-outbox' && typeof d.count === 'number') writeOutboxCount(d.count);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [sendToken]);

  return (
    <iframe
      ref={ref}
      title="RedHead"
      src={initialSrc.current}
      onLoad={sendToken}
      allow="clipboard-write"
      aria-hidden
      tabIndex={-1}
      style={{ display: 'none' }}
    />
  );
}
