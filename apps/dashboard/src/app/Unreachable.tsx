import { useSyncExternalStore } from 'react';
import { reachability } from '../api/client';

/** Shown while the control plane does not answer; queries keep retrying underneath (Review Focus 5). */
export function UnreachableBanner() {
  const reachable = useSyncExternalStore(reachability.subscribe, reachability.get);
  if (reachable) return null;
  return (
    <div role="status" className="banner banner-warn">
      Control plane unreachable — retrying…
    </div>
  );
}
