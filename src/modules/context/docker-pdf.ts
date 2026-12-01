import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const image = 'typstoria-material-pdf:1';
const outputLimit = 2 * 1024 * 1024;

export async function extractPdfInDocker(bytes: Buffer): Promise<string> {
  const docker = process.env.TYPST_DOCKER_BINARY_PATH || 'docker';
  const name = `typstoria-material-pdf-${randomUUID()}`;
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    'PATH',
    'HOME',
    'DOCKER_HOST',
    'DOCKER_CONTEXT',
    'DOCKER_CONFIG',
    'DOCKER_TLS_VERIFY',
    'DOCKER_CERT_PATH',
    'XDG_RUNTIME_DIR',
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  let interrupted = false;
  try {
    return await new Promise<string>((resolve, reject) => {
      const child = spawn(
        docker,
        [
          'run',
          '--rm',
          '-i',
          '--pull=never',
          '--name',
          name,
          '--init',
          '--network=none',
          '--read-only',
          '--cap-drop=ALL',
          '--security-opt=no-new-privileges',
          '--security-opt=seccomp=builtin',
          '--user=1000:1000',
          '--memory=256m',
          '--memory-swap=256m',
          '--cpus=1',
          '--pids-limit=32',
          '--ulimit=core=0:0',
          '--ulimit=cpu=10:10',
          '--ulimit=nofile=128:128',
          '--log-driver=none',
          '--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=16m,mode=1777',
          '--env=HOME=/tmp',
          '--env=LANG=C.UTF-8',
          image,
        ],
        { env, stdio: ['pipe', 'pipe', 'pipe'] },
      );
      const chunks: Buffer[] = [];
      let length = 0;
      let stopped: 'EXTRACTION_LIMIT' | 'EXTRACTION_TIMEOUT' | undefined;
      function stop(reason: NonNullable<typeof stopped>) {
        if (stopped) return;
        stopped = reason;
        interrupted = true;
        child.kill('SIGKILL');
      }
      const timer = setTimeout(() => stop('EXTRACTION_TIMEOUT'), 20_000);
      child.stdout.on('data', (chunk: Buffer) => {
        if (stopped) return;
        length += chunk.length;
        if (length > outputLimit) stop('EXTRACTION_LIMIT');
        else chunks.push(chunk);
      });
      child.stderr.resume();
      child.stdin.on('error', () => undefined);
      child.once('error', () => {
        clearTimeout(timer);
        reject(new Error('PARSER_UNAVAILABLE'));
      });
      child.once('close', (code) => {
        clearTimeout(timer);
        if (stopped) reject(new Error(stopped));
        else if (code === 0) resolve(Buffer.concat(chunks).toString('utf8'));
        else if (code === 124) reject(new Error('EXTRACTION_TIMEOUT'));
        else if (code === null || [125, 126, 127].includes(code))
          reject(new Error('PARSER_UNAVAILABLE'));
        else reject(new Error('PDF_EXTRACTION_FAILED'));
      });
      child.stdin.end(bytes);
    });
  } finally {
    // The in-container deadline also covers host worker shutdown. An interrupted
    // attachment attempts immediate cleanup without letting Docker block the queue.
    if (interrupted)
      await new Promise<void>((resolve) => {
        execFile(docker, ['rm', '--force', name], { env, timeout: 4000 }, () => resolve());
      });
  }
}
