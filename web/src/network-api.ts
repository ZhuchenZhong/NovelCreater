import { useEffect, useState } from 'react';
import { api, messageOf, projectPath } from './api';
import type { NetworkFilterOptionsRequest, NetworkQueryPage, NetworkQueryRequest, NetworkSourcePage, NetworkSourceRequest } from '../../src/network/query-types';

export const queryNetwork = (projectId: string, body: NetworkQueryRequest, signal?: AbortSignal) =>
  api<NetworkQueryPage>(`${projectPath(projectId)}/network/query`, { method: 'POST', body, signal });
export const readNetworkSource = (projectId: string, body: NetworkSourceRequest, signal?: AbortSignal) =>
  api<NetworkSourcePage>(`${projectPath(projectId)}/network/source`, { method: 'POST', body, signal });

/** Every response belongs to its serialized scope/query. Changed requests never render old data. */
export function useNetworkRequest<T>(projectId: string, route: 'query' | 'source' | 'filter-options', body: NetworkQueryRequest | NetworkSourceRequest | NetworkFilterOptionsRequest, initial?: T) {
  const serialized = JSON.stringify(body), key = `${projectId}:${route}:${serialized}`;
  const [seed] = useState(() => ({ key, data: initial }));
  const [state, setState] = useState<{ key: string; data?: T; error?: string; loading: boolean }>(() => ({ key, data: initial, loading: initial === undefined }));
  useEffect(() => {
    if (seed.key === key && seed.data !== undefined) { setState({ key, data: seed.data, loading: false }); return; }
    const controller = new AbortController(); let current = true;
    setState({ key, loading: true });
    void api<T>(`${projectPath(projectId)}/network/${route}`, { method: 'POST', body: JSON.parse(serialized), signal: controller.signal })
      .then(data => { if (current) setState({ key, data, loading: false }); })
      .catch(error => { if (current) setState({ key, error: messageOf(error), loading: false }); });
    return () => { current = false; controller.abort(); };
  }, [projectId, route, serialized, key, seed]);
  return state.key === key ? state : { key, loading: true };
}
