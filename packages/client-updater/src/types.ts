export type UpdateSource = 'github-releases' | 'generic-manifest';
export type UpdateChannel = 'stable' | 'beta';
export type UpdateKind = 'fast-runtime' | 'full-installer';
export type InstallKind = 'installed' | 'portable' | 'dev';

export interface ClientCapabilities {
  fastRuntime: boolean;
  fullInstaller: boolean;
}

/** Facts supplied by the Host. The provider never trusts a plugin-local copy of them. */
export interface ClientInfo {
  appVersion: string;
  shellVersion: string;
  runtimeVersion: string;
  platform: string;
  arch: string;
  installKind: InstallKind;
  capabilities: ClientCapabilities;
  failedVersions: string[];
}

export interface UpdateTarget {
  targetVersion: string;
  kind: UpdateKind;
  url: string;
  sha256: string;
  size: number;
  assetName: string;
  shellVersion: string;
  minShellVersion?: string;
  maxShellVersion?: string;
  entry?: string;
}

export interface UpdateProviderConfig {
  source: UpdateSource;
  owner: string;
  repo: string;
  githubBase: string;
  githubToken?: string;
  manifestUrl?: string;
  headers?: Record<string, string>;
  channel: UpdateChannel;
  autoCheck: boolean;
  autoDownload: boolean;
  allowInsecureOrigin?: string;
}

export interface CheckOptions {
  manual: boolean;
  signal?: AbortSignal;
}

export interface CheckResult {
  autoCheck: boolean;
  autoDownload: boolean;
  target: UpdateTarget | null;
  fallback?: UpdateTarget;
  manifestUrl?: string;
  /** Manual checks only: lets the Host offer a retry instead of silent "no update". */
  failure?: 'configuration' | 'source';
}

export type UpdatePhase =
  | 'checking'
  | 'idle'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'ready'
  | 'applying'
  | 'failed';

export interface PresentState {
  phase: UpdatePhase;
  version?: string;
  progress?: number;
}

export type PresentAction = 'download' | 'restart' | 'retry';

export interface PresentResult {
  text: string;
  action?: PresentAction;
  /** Normalized progress in 0..1; only the text renders a percentage. */
  progress?: number;
}

export interface UpdateProvider {
  check(info: ClientInfo, options: CheckOptions): Promise<CheckResult>;
  present(state: PresentState): PresentResult | null;
}

export interface FastRuntimeEntry {
  minShellVersion: string;
  maxShellVersion: string;
  url: string;
  sha256: string;
  size: number;
  assetName: string;
  entry: string;
}

export interface FullInstallerEntry {
  url: string;
  sha256: string;
  size: number;
  assetName: string;
}

export interface UpdateManifest {
  version: string;
  publishedAt: string;
  releaseNotes: string;
  channel: UpdateChannel;
  fastRuntime?: Record<string, FastRuntimeEntry>;
  fullInstaller: Record<string, FullInstallerEntry>;
}
