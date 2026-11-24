import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { TinymistRuntime, TinymistWorkspace } from './tinymist-runtime';

const sandbox = {
  systemdRun: '/usr/bin/systemd-run',
  bubblewrap: '/usr/bin/bwrap',
  prlimit: '/usr/bin/prlimit',
} as const;

export class LinuxTinymistRuntime implements TinymistRuntime {
  constructor(private readonly binary: string) {}

  async available() {
    const uid = process.getuid?.();
    if (process.platform !== 'linux' || !uid) return false;
    try {
      await Promise.all([
        ...[resolve(this.binary), ...Object.values(sandbox)].map((path) =>
          access(path, constants.X_OK),
        ),
        access(`/run/user/${uid}/bus`),
      ]);
      return true;
    } catch {
      return false;
    }
  }

  async start(input: TinymistWorkspace) {
    if (!(await this.available())) throw new Error('Linux editor sandbox unavailable');
    const uid = process.getuid?.(),
      gid = process.getgid?.();
    if (!uid || gid === undefined)
      throw new Error('Linux editor runner requires a non-root host identity');
    const runtime = `/run/user/${uid}`;
    const unit = `typstoria-editor-${randomUUID()}`;
    const { workspace, catalog } = input;
    const binary = resolve(this.binary);
    const env = {
      PATH: '/usr/bin:/bin',
      LANG: 'C.UTF-8',
      XDG_RUNTIME_DIR: runtime,
      DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus`,
    };
    const processHandle = spawn(
      sandbox.systemdRun,
      [
        '--user',
        '--wait',
        '--pipe',
        '--collect',
        `--unit=${unit}`,
        '-p',
        'MemoryMax=536870912',
        '-p',
        'MemorySwapMax=0',
        '-p',
        'CPUQuota=100%',
        '-p',
        'TasksMax=32',
        '-p',
        'RuntimeMaxSec=3600',
        '-p',
        'KillMode=control-group',
        '-p',
        'NoNewPrivileges=yes',
        '-p',
        'RestrictSUIDSGID=yes',
        '-p',
        'LockPersonality=yes',
        '--',
        sandbox.prlimit,
        '--core=0',
        '--nofile=128',
        '--fsize=1048576',
        '--',
        sandbox.bubblewrap,
        '--unshare-all',
        '--die-with-parent',
        '--new-session',
        '--cap-drop',
        'ALL',
        '--uid',
        String(uid),
        '--gid',
        String(gid),
        '--clearenv',
        '--setenv',
        'HOME',
        '/tmp',
        '--setenv',
        'LANG',
        'C.UTF-8',
        '--ro-bind',
        '/usr',
        '/usr',
        '--ro-bind',
        '/lib',
        '/lib',
        '--ro-bind',
        '/lib64',
        '/lib64',
        '--dir',
        '/runtime',
        '--ro-bind',
        binary,
        '/runtime/tinymist',
        '--ro-bind',
        workspace,
        '/input',
        '--ro-bind',
        join(catalog, 'packages'),
        '/packages',
        '--ro-bind',
        join(catalog, 'fonts'),
        '/fonts',
        '--proc',
        '/proc',
        '--dev',
        '/dev',
        '--tmpfs',
        '/tmp',
        '--remount-ro',
        '/',
        '--chdir',
        '/input',
        '/runtime/tinymist',
        'lsp',
        '--ignore-system-fonts',
        '--font-path',
        '/input',
      ],
      { env, stdio: ['pipe', 'pipe', 'pipe'] },
    );

    return {
      process: processHandle,
      stop() {
        // The transient unit owns descendants; kill also after a race with unit creation.
        const kill = () => {
          const child = spawn('/usr/bin/systemctl', ['--user', 'kill', '--signal=KILL', unit], {
            env,
            stdio: 'ignore',
          });
          child.on('error', () => undefined);
        };
        kill();
        const retry = setTimeout(kill, 300);
        retry.unref();
      },
    };
  }
}
