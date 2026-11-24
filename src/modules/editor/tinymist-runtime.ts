import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { AppConfigService } from '../../config/app-config.service';
import { LinuxTinymistRuntime } from './linux-tinymist-runtime';
import { DockerTinymistRuntime } from './docker-tinymist-runtime';

export type TinymistWorkspace = { workspace: string; catalog: string };
export type RunningTinymist = {
  process: ChildProcessWithoutNullStreams;
  stop(): void | Promise<void>;
};

export interface TinymistRuntime {
  available(): Promise<boolean>;
  start(input: TinymistWorkspace): Promise<RunningTinymist>;
}

export function createTinymistRuntime(config: AppConfigService): TinymistRuntime {
  return config.tinymistRunner === 'docker'
    ? new DockerTinymistRuntime(config.typstDockerBinaryPath, config.tinymistDockerImage)
    : new LinuxTinymistRuntime(config.tinymistBinaryPath);
}
