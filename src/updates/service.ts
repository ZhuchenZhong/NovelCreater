import { applicationVersion } from '../version.js';
import { compareVersions, latestVersion, releaseInfo, request, UpdateError, type Release, type Request } from './github.js';
import { installRelease, packageLocation } from './install.js';

export interface UpdateStatus {
  current: string;
  portable: boolean;
  state: 'idle' | 'checking' | 'current' | 'available' | 'downloading' | 'verifying' | 'preparing' | 'ready' | 'failed';
  latest?: string;
  bytes?: number;
  received?: number;
  sha256?: string;
  error?: UpdateError['reason'];
}

export class Updates {
  private status: UpdateStatus;
  private release?: Release;
  private operation?: { stop: AbortController; done: Promise<void> };
  private closed = false;
  constructor(private readonly location = packageLocation(), private readonly send: Request = request,
    private readonly current = applicationVersion) {
    this.status = { state: 'idle', current, portable: !!location };
  }
  snapshot(): UpdateStatus { return { ...this.status }; }

  private start(action: (signal: AbortSignal) => Promise<void>, timeout: number) {
    const stop = new AbortController(), signal = AbortSignal.any([stop.signal, AbortSignal.timeout(timeout)]);
    const done = action(signal).catch((e: NodeJS.ErrnoException) => {
      if (stop.signal.aborted) {
        this.status = this.release ? this.available(this.release) : { current: this.current, portable: !!this.location, state: 'idle' };
        return;
      }
      const error = e instanceof UpdateError ? e.reason :
        ['ENOSPC', 'EPERM', 'EACCES', 'EROFS', 'ENOTEMPTY', 'EBUSY'].includes(e.code ?? '') ? 'storage' : 'network';
      this.status = { current: this.current, portable: !!this.location, state: 'failed', error };
    }).finally(() => { this.operation = undefined; });
    this.operation = { stop, done };
  }
  private available(release: Release): UpdateStatus {
    return { current: this.current, portable: !!this.location, state: 'available',
      latest: release.version, bytes: release.bytes, sha256: release.sha256 };
  }
  check() {
    if (this.closed || this.operation || this.status.state === 'ready') return this.snapshot();
    this.release = undefined;
    this.status = { current: this.current, portable: !!this.location, state: 'checking' };
    this.start(async signal => {
      const version = await latestVersion(signal, this.send);
      if (compareVersions(version, this.current) <= 0) {
        this.status = { ...this.status, state: 'current' };
        return;
      }
      const release = await releaseInfo(version, signal, this.send);
      signal.throwIfAborted();
      this.release = release;
      this.status = this.available(release);
    }, 30_000);
    return this.snapshot();
  }
  install(version: unknown, sha256: unknown) {
    const release = this.release, location = this.location;
    if (this.closed || this.operation || !location || this.status.state !== 'available' ||
      !release || version !== release.version || sha256 !== release.sha256) return;
    this.status = { ...this.status, state: 'downloading', received: 0 };
    this.start(async signal => {
      await installRelease(location, release, signal, (state, received) => {
        this.status = { ...this.status, state, received };
      }, this.send);
      this.status = { ...this.status, state: 'ready' };
    }, 15 * 60_000);
    return this.snapshot();
  }
  async cancel() {
    this.operation?.stop.abort();
    await this.operation?.done;
    return this.snapshot();
  }
  async close() { this.closed = true; await this.cancel(); }
}
