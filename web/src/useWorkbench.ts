import { useCallback, useEffect, useRef, useState } from 'react';
import { api, messageOf, projectPath, session } from './api';
import type { Connection, JobDetail, Project, ProjectDetail, Session } from './types';

export function useWorkbench() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [connections, setConnections] = useState<Connection[]>([]);
  const [version, setVersion] = useState('');
  const [capabilities, setCapabilities] = useState<Session['capabilities']>();
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<ProjectDetail | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [jobDetail, setJobDetail] = useState<JobDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [refreshIndex, setRefreshIndex] = useState(0);
  const epoch = useRef(0);
  const polling = useRef<AbortController | null>(null);
  const refresh = useCallback(() => setRefreshIndex(value => value + 1), []);
  useEffect(() => {
    const abort = new AbortController();
    let cancelled = false;
    void Promise.all([
      api<{ projects: Project[] }>('/projects', { signal: abort.signal }),
      api<{ connections: Connection[] }>('/connections', { signal: abort.signal }),
      session(),
    ]).then(([p, c, s]) => {
      if (cancelled) return;
      setProjects(p.projects); setConnections(c.connections); setCapabilities(s.capabilities); setVersion(s.version);
      setSelected(current => {
        const id = current ?? new URLSearchParams(location.hash.slice(1)).get('project');
        return id && p.projects.some(project => project.id === id) ? id : null;
      });
      setError('');
    }).catch(err => { if (!cancelled) setError(messageOf(err)); }).finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; abort.abort(); };
  }, [refreshIndex]);
  useEffect(() => {
    const currentEpoch = ++epoch.current;
    if (!selected) return;
    const abort = new AbortController();
    polling.current = abort;
    let timeout: ReturnType<typeof setTimeout>;
    let cancelled = false;
    async function poll() {
      try {
        const next = await api<ProjectDetail>(projectPath(selected!), { signal: abort.signal });
        const chosenJobId = jobId && next.jobs.some(job => job.id === jobId) ? jobId : (next.jobs.find(job => !['completed', 'cancelled'].includes(job.status)) ?? next.jobs[0])?.id;
        const nextJob = chosenJobId ? await api<JobDetail>(`${projectPath(selected!)}/jobs/${encodeURIComponent(chosenJobId)}`, { signal: abort.signal }) : null;
        if (cancelled || currentEpoch !== epoch.current) return;
        setDetail({ ...next, jobs: next.jobs.map(job => job.id === nextJob?.job.id ? nextJob.job : job) }); setJobDetail(nextJob); setError('');
        setProjects(current => current.map(project => project.id === next.project.id ? { ...next.project, archive: next.archive ?? next.project.archive, restoration: next.restoration ?? next.project.restoration } : project));
      } catch (err) { if (!cancelled && currentEpoch === epoch.current && !abort.signal.aborted) setError(messageOf(err)); }
      finally { if (!cancelled && !abort.signal.aborted) timeout = setTimeout(() => { void poll(); }, 1500); }
    }
    void poll();
    return () => { cancelled = true; abort.abort(); clearTimeout(timeout); };
  }, [selected, jobId, refreshIndex]);
  const selectProject = (id: string | null) => {
    history.replaceState(null, '', id ? '#project=' + encodeURIComponent(id) : location.pathname + location.search);
    setJobId(null);
    if (id === selected) return;
    epoch.current++; polling.current?.abort(); setSelected(id); setDetail(null); setJobDetail(null);
  };
  const reopenProject = (id: string) => {
    history.replaceState(null, '', '#project=' + encodeURIComponent(id));
    epoch.current++; polling.current?.abort(); setSelected(id); setJobId(null); setDetail(null); setJobDetail(null); refresh();
  };
  return { projects, connections, capabilities, version, selected, selectProject, reopenProject, detail: detail?.project.id === selected ? detail : null,
    jobDetail: jobDetail?.job.projectId === selected ? jobDetail : null, setJobId, refresh, loading, error, setError };
}
