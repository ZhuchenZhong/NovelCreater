import { spawn } from 'node:child_process';
import { join } from 'node:path';

/** Implementations must never persist plaintext. scope binds ciphertext to its owning record. */
export interface SecretVault {
  protect(plaintext: string, scope: string): Promise<string>;
  unprotect(ciphertext: string, scope: string): Promise<string>;
}

export type SecretVaultErrorCode = 'VAULT_UNSUPPORTED' | 'VAULT_INVALID_INPUT' | 'VAULT_PROTECT_FAILED' | 'VAULT_UNPROTECT_FAILED';
export class SecretVaultError extends Error {
  constructor(public readonly code: SecretVaultErrorCode) {
    super(`Credential storage failed: ${code}`);
    this.name = 'SecretVaultError';
  }
}

const PREFIX = 'dpapi-current-user-v1:';
const MAX_SECRET_BYTES = 131_072;
const MAX_CIPHER_BYTES = 524_288;
const validString = (value: unknown): value is string => typeof value === 'string' && !/[\ud800-\udfff]/u.test(value);
const base64 = (value: string): boolean => value.length > 0 && value.length % 4 === 0 && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value);

// This script is static code. No credential, ciphertext or caller input is interpolated
// into process arguments. The JSON bridge is ASCII; secret bytes only travel via pipes.
const DPAPI_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  Add-Type -AssemblyName System.Security
  $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
  $bytes = [Convert]::FromBase64String($request.value)
  $entropy = [Convert]::FromBase64String($request.entropy)
  if ($request.mode -eq 'protect') {
    $result = [Security.Cryptography.ProtectedData]::Protect($bytes, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)
  } elseif ($request.mode -eq 'unprotect') {
    $result = [Security.Cryptography.ProtectedData]::Unprotect($bytes, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)
  } else { exit 1 }
  [Console]::Out.Write([Convert]::ToBase64String($result))
  exit 0
} catch { exit 1 }
`;

/** Windows DPAPI CurrentUser. No plaintext fallback is available on other platforms. */
export class WindowsDpapiVault implements SecretVault {
  async protect(plaintext: string, scope: string): Promise<string> {
    this.assertSupported();
    if (!validString(plaintext) || Buffer.byteLength(plaintext, 'utf8') < 1 || Buffer.byteLength(plaintext, 'utf8') > MAX_SECRET_BYTES) {
      throw new SecretVaultError('VAULT_INVALID_INPUT');
    }
    const result = await this.bridge('protect', Buffer.from(plaintext, 'utf8').toString('base64'), scope);
    return PREFIX + result;
  }

  async unprotect(ciphertext: string, scope: string): Promise<string> {
    this.assertSupported();
    if (typeof ciphertext !== 'string' || !ciphertext.startsWith(PREFIX) || ciphertext.length > MAX_CIPHER_BYTES || !base64(ciphertext.slice(PREFIX.length))) {
      throw new SecretVaultError('VAULT_INVALID_INPUT');
    }
    const result = await this.bridge('unprotect', ciphertext.slice(PREFIX.length), scope);
    const bytes = Buffer.from(result, 'base64');
    try {
      if (bytes.byteLength < 1 || bytes.byteLength > MAX_SECRET_BYTES) throw new Error('invalid');
      // Fatal decoding rejects corrupt/non-UTF8 payloads instead of altering a secret.
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch { throw new SecretVaultError('VAULT_UNPROTECT_FAILED'); }
    finally { bytes.fill(0); }
  }

  private assertSupported(): void {
    if (process.platform !== 'win32') throw new SecretVaultError('VAULT_UNSUPPORTED');
  }

  private async bridge(mode: 'protect' | 'unprotect', value: string, scope: string): Promise<string> {
    if (!validString(scope) || !scope || Buffer.byteLength(scope, 'utf8') > 1024) throw new SecretVaultError('VAULT_INVALID_INPUT');
    const errorCode = mode === 'protect' ? 'VAULT_PROTECT_FAILED' : 'VAULT_UNPROTECT_FAILED';
    // SystemRoot selects a Windows system executable, never a PATH-provided script.
    const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
    const executable = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    // DPAPI uses the current Windows process token; it does not need API account
    // variables. Keep only OS paths needed by the installed PowerShell/.NET runtime.
    const env: NodeJS.ProcessEnv = { SystemRoot: systemRoot, WINDIR: process.env.WINDIR ?? systemRoot };
    for (const name of ['TEMP', 'TMP'] as const) if (process.env[name]) env[name] = process.env[name];
    return await new Promise<string>((resolve, reject) => {
      let settled = false;
      let output = '';
      const child = spawn(executable, ['-NoProfile', '-NonInteractive', '-Command', DPAPI_SCRIPT], {
        windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], env,
      });
      const fail = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.kill();
        output = '';
        reject(new SecretVaultError(errorCode));
      };
      const timer = setTimeout(fail, 15_000);
      child.on('error', fail);
      child.stdin.on('error', fail);
      child.stdout.setEncoding('ascii');
      child.stdout.on('data', (chunk: string) => {
        if (settled) return;
        output += chunk;
        if (output.length > MAX_CIPHER_BYTES) fail();
      });
      child.on('close', code => {
        if (settled) return;
        if (code !== 0 || !base64(output)) { fail(); return; }
        settled = true;
        clearTimeout(timer);
        resolve(output);
        output = '';
      });
      child.stdin.end(JSON.stringify({ mode, value, entropy: Buffer.from(`NovelCreater:v1:${scope}`, 'utf8').toString('base64') }));
    });
  }
}
