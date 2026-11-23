import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { ServiceUnavailableException } from '@nestjs/common';

export type LspMessage = {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: unknown;
};
const unavailable = () =>
  new ServiceUnavailableException({
    code: 'EDITOR_UNAVAILABLE',
    message:
      'The isolated language server is unavailable. Check Tinymist and Linux sandbox prerequisites.',
  });

/** One process and one bounded stdio stream per workspace; user JSON never controls process arguments. */
export class Tinymist {
  private nextId = 0;
  private buffer = Buffer.alloc(0);
  private readonly pending = new Map<
    number,
    { resolve: (result: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >();
  private readonly process: ChildProcessWithoutNullStreams;
  private readonly unit = `typstoria-editor-${randomUUID()}`;
  private readonly env: NodeJS.ProcessEnv;
  private stopped = false;
  onNotification?: (message: LspMessage) => void;
  onExit?: () => void;
  private constructor(binary: string, workspace: string, catalog: string) {
    const uid = process.getuid?.(),
      gid = process.getgid?.();
    if (!uid || gid === undefined) throw unavailable();
    const runtime = `/run/user/${uid}`;
    this.env = {
      PATH: '/usr/bin:/bin',
      LANG: 'C.UTF-8',
      XDG_RUNTIME_DIR: runtime,
      DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus`,
    };
    this.process = spawn(
      '/usr/bin/systemd-run',
      [
        '--user',
        '--wait',
        '--pipe',
        '--collect',
        `--unit=${this.unit}`,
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
        '/usr/bin/prlimit',
        '--core=0',
        '--nofile=128',
        '--fsize=1048576',
        '--',
        '/usr/bin/bwrap',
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
      { env: this.env, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let errorBytes = 0;
    this.process.stderr.on('data', (bytes: Buffer) => {
      errorBytes += bytes.length;
      if (errorBytes > 256 * 1024) this.close();
    });
    this.process.stdout.on('data', (bytes: Buffer) => this.read(bytes));
    this.process.stdin.on('error', () => this.close());
    this.process.on('error', () => this.close());
    this.process.on('close', () => {
      this.close();
      this.onExit?.();
    });
  }
  static async start(binary: string, workspace: string, catalog: string): Promise<Tinymist> {
    const path = resolve(binary);
    await access(path).catch(() => {
      throw unavailable();
    });
    const server = new Tinymist(path, workspace, catalog);
    try {
      await server.request('initialize', {
        processId: null,
        rootUri: 'file:///input',
        workspaceFolders: [{ uri: 'file:///input', name: 'Document' }],
        capabilities: {
          general: { positionEncodings: ['utf-16'] },
          textDocument: {
            publishDiagnostics: { versionSupport: true },
            completion: { completionItem: { snippetSupport: true } },
            documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          },
          workspace: { configuration: true },
        },
        initializationOptions: {
          rootPath: '/input',
          systemFonts: false,
          fontPaths: ['/input', '/fonts'],
          exportPdf: 'never',
          formatterMode: 'typstyle',
          typstExtraArgs: ['--package-path', '/packages', '--package-cache-path', '/packages'],
        },
      });
      server.notify('initialized', {});
      return server;
    } catch {
      server.close();
      throw unavailable();
    }
  }
  request(method: string, params: unknown): Promise<unknown> {
    if (this.stopped || this.pending.size >= 16) return Promise.reject(unavailable());
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(unavailable());
        this.close();
      }, 10000);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }
  notify(method: string, params: unknown) {
    if (!this.stopped) this.send({ jsonrpc: '2.0', method, params });
  }
  close() {
    if (this.stopped) return;
    this.stopped = true;
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(unavailable());
    }
    this.pending.clear();
    this.process.stdin.destroy();
    this.process.kill('SIGTERM');
    // The transient unit owns descendants; kill also after a race with unit creation.
    const kill = () => {
      const child = spawn('/usr/bin/systemctl', ['--user', 'kill', '--signal=KILL', this.unit], {
        env: this.env,
        stdio: 'ignore',
      });
      child.on('error', () => undefined);
    };
    kill();
    const retry = setTimeout(kill, 300);
    retry.unref();
  }
  private send(message: LspMessage) {
    const body = Buffer.from(JSON.stringify(message));
    if (body.length > 8 * 1024 * 1024) {
      this.close();
      return;
    }
    this.process.stdin.write(
      Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]),
    );
  }
  private read(bytes: Buffer) {
    if (this.stopped) return;
    this.buffer = Buffer.concat([this.buffer, bytes]);
    if (this.buffer.length > 2 * 1024 * 1024 + 8192) {
      this.close();
      return;
    }
    while (true) {
      const split = this.buffer.indexOf('\r\n\r\n');
      if (split < 0) {
        if (this.buffer.length > 8192) this.close();
        return;
      }
      const header = this.buffer.subarray(0, split).toString('ascii'),
        match = /^Content-Length: (\d+)$/im.exec(header);
      const length = Number(match?.[1]);
      if (!Number.isSafeInteger(length) || length < 0 || length > 2 * 1024 * 1024) {
        this.close();
        return;
      }
      if (this.buffer.length < split + 4 + length) return;
      let message: LspMessage;
      try {
        message = JSON.parse(
          this.buffer.subarray(split + 4, split + 4 + length).toString('utf8'),
        ) as LspMessage;
      } catch {
        this.close();
        return;
      }
      this.buffer = this.buffer.subarray(split + 4 + length);
      if (message.method && message.id !== undefined) {
        const items = message.params as { items?: unknown[] } | undefined;
        this.send({
          jsonrpc: '2.0',
          id: message.id,
          result:
            message.method === 'workspace/configuration'
              ? (items?.items ?? []).map(() => null)
              : null,
        });
      } else if (message.method) this.onNotification?.(message);
      else if (typeof message.id === 'number') {
        const request = this.pending.get(message.id);
        if (request) {
          this.pending.delete(message.id);
          clearTimeout(request.timer);
          if (message.error) request.reject(unavailable());
          else request.resolve(message.result);
        }
      }
    }
  }
}
