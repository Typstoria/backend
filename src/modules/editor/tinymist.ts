import { ServiceUnavailableException } from '@nestjs/common';
import type { RunningTinymist, TinymistRuntime } from './tinymist-runtime';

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
      'The isolated language server is unavailable. The editor runtime could not start or respond.',
  });

/** One process and one bounded stdio stream per workspace; user JSON never controls process arguments. */
export class Tinymist {
  private nextId = 0;
  private buffer = Buffer.alloc(0);
  private readonly pending = new Map<
    number,
    { resolve: (result: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >();
  private stopped = false;
  private cleanup?: void | Promise<void>;
  onNotification?: (message: LspMessage) => void;
  onExit?: () => void;
  private constructor(private readonly runtime: RunningTinymist) {
    const process = runtime.process;
    let errorBytes = 0;
    process.stderr.on('data', (bytes: Buffer) => {
      errorBytes += bytes.length;
      if (errorBytes > 256 * 1024) void this.close();
    });
    process.stdout.on('data', (bytes: Buffer) => this.read(bytes));
    process.stdin.on('error', () => void this.close());
    process.on('error', () => void this.close());
    process.on('close', () => {
      void this.close();
      this.onExit?.();
    });
  }
  static available(runtime: TinymistRuntime) {
    return runtime.available();
  }
  static async start(
    runtime: TinymistRuntime,
    workspace: string,
    catalog: string,
  ): Promise<Tinymist> {
    let server: Tinymist | undefined;
    try {
      server = new Tinymist(await runtime.start({ workspace, catalog }));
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
      await server?.close();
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
        void this.close();
      }, 10000);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }
  notify(method: string, params: unknown) {
    if (!this.stopped) this.send({ jsonrpc: '2.0', method, params });
  }
  close() {
    if (this.stopped) return this.cleanup;
    this.stopped = true;
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(unavailable());
    }
    this.pending.clear();
    this.runtime.process.stdin.destroy();
    this.runtime.process.kill('SIGTERM');
    this.cleanup = this.runtime.stop();
    return this.cleanup;
  }
  private send(message: LspMessage) {
    const body = Buffer.from(JSON.stringify(message));
    if (body.length > 8 * 1024 * 1024) {
      void this.close();
      return;
    }
    this.runtime.process.stdin.write(
      Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]),
    );
  }
  private read(bytes: Buffer) {
    if (this.stopped) return;
    this.buffer = Buffer.concat([this.buffer, bytes]);
    if (this.buffer.length > 2 * 1024 * 1024 + 8192) {
      void this.close();
      return;
    }
    while (true) {
      const split = this.buffer.indexOf('\r\n\r\n');
      if (split < 0) {
        if (this.buffer.length > 8192) void this.close();
        return;
      }
      const header = this.buffer.subarray(0, split).toString('ascii'),
        match = /^Content-Length: (\d+)$/im.exec(header);
      const length = Number(match?.[1]);
      if (!Number.isSafeInteger(length) || length < 0 || length > 2 * 1024 * 1024) {
        void this.close();
        return;
      }
      if (this.buffer.length < split + 4 + length) return;
      let message: LspMessage;
      try {
        message = JSON.parse(
          this.buffer.subarray(split + 4, split + 4 + length).toString('utf8'),
        ) as LspMessage;
      } catch {
        void this.close();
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
