import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { TinymistRuntime, TinymistWorkspace } from './tinymist-runtime';

const runtimeLifetimeSeconds = 3600;
const imageIdPattern = /^sha256:[a-f0-9]{64}$/;

function readonlyMount(source: string, target: string) {
  return `type=bind,"source=${source.replaceAll('"', '""')}",target=${target},readonly`;
}

export class DockerTinymistRuntime implements TinymistRuntime {
  private readonly env: NodeJS.ProcessEnv = {};
  private probe?: { expiresAt: number; image: Promise<string | undefined> };

  constructor(
    private readonly binary: string,
    private readonly image: string,
  ) {
    for (const key of [
      'PATH',
      'HOME',
      'DOCKER_HOST',
      'DOCKER_CONTEXT',
      'DOCKER_CONFIG',
      'DOCKER_TLS_VERIFY',
      'DOCKER_CERT_PATH',
      'XDG_RUNTIME_DIR',
    ])
      if (process.env[key] !== undefined) this.env[key] = process.env[key];
  }

  private localImage() {
    if (this.probe && Date.now() < this.probe.expiresAt) return this.probe.image;
    const image = new Promise<string | undefined>((resolve) => {
      execFile(
        this.binary,
        ['image', 'inspect', '--format', '{{.Id}}', '--', this.image],
        { env: this.env, timeout: 2500, maxBuffer: 4096 },
        (error, stdout) => {
          const id = stdout.trim();
          resolve(!error && imageIdPattern.test(id) ? id : undefined);
        },
      );
    });
    this.probe = { expiresAt: Date.now() + 5000, image };
    return image;
  }

  async available() {
    return Boolean(process.getuid?.() && (await this.localImage()));
  }

  async start({ workspace, catalog }: TinymistWorkspace) {
    const uid = process.getuid?.();
    const gid = process.getgid?.();
    const imageId = await this.localImage();
    if (!uid || gid === undefined || !imageId) throw new Error('Docker editor runtime unavailable');
    const name = `typstoria-editor-${randomUUID()}`;
    const processHandle = spawn(
      this.binary,
      [
        'run',
        '--rm',
        '--interactive',
        '--pull=never',
        '--name',
        name,
        '--label',
        'typstoria.editor=true',
        '--init',
        '--network=none',
        '--read-only',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        '--security-opt=seccomp=builtin',
        '--memory=536870912',
        '--memory-swap=536870912',
        '--cpus=1',
        '--pids-limit=32',
        '--ulimit',
        'nofile=128:128',
        '--ulimit',
        'core=0:0',
        '--ulimit',
        'fsize=1048576:1048576',
        '--log-driver=none',
        '--tmpfs',
        '/tmp:rw,noexec,nosuid,nodev,size=32m,mode=1777',
        '--user',
        `${uid}:${gid}`,
        '--env',
        'HOME=/tmp',
        '--env',
        'LANG=C.UTF-8',
        '--mount',
        readonlyMount(workspace, '/input'),
        '--mount',
        readonlyMount(join(catalog, 'packages'), '/packages'),
        '--mount',
        readonlyMount(join(catalog, 'fonts'), '/fonts'),
        '--workdir=/input',
        '--entrypoint=/usr/bin/timeout',
        imageId,
        '--kill-after=2s',
        `${runtimeLifetimeSeconds}s`,
        '/usr/local/bin/tinymist',
        'lsp',
        '--ignore-system-fonts',
        '--font-path',
        '/input',
      ],
      { env: this.env, stdio: ['pipe', 'pipe', 'pipe'] },
    );

    const remove = () =>
      new Promise<boolean>((resolve) => {
        execFile(
          this.binary,
          ['rm', '--force', name],
          {
            env: this.env,
            timeout: 2500,
            maxBuffer: 4096,
          },
          (error) => resolve(!error),
        );
      });
    return {
      process: processHandle,
      async stop() {
        if (await remove()) return;
        // A failed first removal may precede Docker allocating the requested name.
        await new Promise<void>((resolve) => setTimeout(resolve, 250));
        await remove();
      },
    };
  }
}
