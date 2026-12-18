import { createContext, useContext } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';

export const RedHeadClientContext = createContext<{ client: MatrixClient; standalone: boolean; embedded?: boolean } | null>(null);

export function useRedHeadClient(): MatrixClient {
  const v = useContext(RedHeadClientContext);
  if (!v) throw new Error('RedHeadClientContext не задан');
  return v.client;
}

export function useRedHeadStandalone(): boolean {
  return useContext(RedHeadClientContext)?.standalone ?? false;
}

export function useRedHeadEmbedded(): boolean {
  return useContext(RedHeadClientContext)?.embedded ?? false;
}
