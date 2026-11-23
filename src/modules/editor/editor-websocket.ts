import {
  HttpException,
  Injectable,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import type { Server, IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import { AppConfigService } from '../../config/app-config.service';
import { EditorService, type EditorEntry } from './editor.service';
import type { EditorMethod } from './editor.dto';
import { editorUri } from './editor-policy';

const object = z.record(z.string(), z.unknown());
const rpc = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.number().int(), z.string().max(100)]).optional(),
  method: z.string().max(100),
  params: object.optional(),
});
const methods: Record<string, EditorMethod> = {
  'textDocument/completion': 'completion',
  'textDocument/hover': 'hover',
  'textDocument/definition': 'definition',
  'textDocument/formatting': 'formatting',
  'textDocument/documentSymbol': 'outline',
};
const document = z.object({ textDocument: z.object({ uri: z.string().max(250) }) });
const position = z.object({
  line: z.number().int().min(0).max(1048576),
  character: z.number().int().min(0).max(1048576),
});
const update = z.object({
  textDocument: z.object({
    uri: z.string().max(250),
    version: z.number().int().min(1).max(2147483647),
  }),
  contentChanges: z.array(z.strictObject({ text: z.string() })).length(1),
});
const open = z.object({
  textDocument: z.object({
    uri: z.string().max(250),
    languageId: z.literal('typst'),
    version: z.number().int().min(1).max(2147483647),
    text: z.string(),
  }),
});
@Injectable()
export class EditorWebSocket implements OnApplicationBootstrap, OnModuleDestroy {
  private server?: Server;
  private readonly sockets = new WebSocketServer({
    noServer: true,
    maxPayload: 8 * 1024 * 1024,
    perMessageDeflate: false,
    handleProtocols: (protocols) =>
      protocols.has('typstoria.editor.v1') ? 'typstoria.editor.v1' : false,
  });
  constructor(
    private readonly adapter: HttpAdapterHost,
    private readonly editor: EditorService,
    private readonly config: AppConfigService,
  ) {}
  onApplicationBootstrap() {
    this.server = this.adapter.httpAdapter.getHttpServer() as Server;
    this.server.on('upgrade', this.upgrade);
  }
  onModuleDestroy() {
    this.server?.off('upgrade', this.upgrade);
    for (const ws of this.sockets.clients) ws.terminate();
    this.sockets.close();
  }
  private readonly upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const match = /^\/api\/editor-sessions\/([a-f0-9-]{36})\/lsp$/.exec(req.url ?? '');
    if (!match) {
      socket.destroy();
      return;
    }
    const reject = () => {
      if (!socket.destroyed) socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    };
    const origin = req.headers.origin;
    if (
      origin &&
      !this.config.corsOrigins.includes(origin) &&
      origin !== this.config.publicWebUrl
    ) {
      reject();
      return;
    }
    const protocols = (req.headers['sec-websocket-protocol'] ?? '').split(',').map((v) => v.trim());
    const ticket = protocols.find((v) => /^ticket\.[A-Za-z0-9_-]{43}$/.test(v));
    if (!protocols.includes('typstoria.editor.v1') || !ticket) {
      reject();
      return;
    }
    void this.editor
      .consumeTicket(match[1]!, ticket.slice(7))
      .then((entry) => {
        if (socket.destroyed) return;
        this.sockets.handleUpgrade(req, socket, head, (ws) => this.bind(ws, entry));
      })
      .catch(reject);
  };
  private bind(ws: WebSocket, entry: EditorEntry) {
    const send = (value: unknown) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      const body = JSON.stringify(value);
      if (ws.bufferedAmount + Buffer.byteLength(body) > 2 * 1024 * 1024) {
        ws.terminate();
        return;
      }
      ws.send(body);
    };
    entry.send = (message) => {
      void this.editor
        .authorized(entry)
        .then((valid) => {
          if (valid) send(message);
          else ws.close(1008, 'Access revoked');
        })
        .catch(() => ws.close(1008, 'Access revoked'));
    };
    entry.closeSocket = () => ws.close(1000, 'Workspace closed');
    let pending = 0;
    let changes = Promise.resolve();
    ws.on('message', (bytes, isBinary) => {
      if (isBinary || ++pending > 32) {
        ws.close(1008, 'Message limit');
        return;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(bytes.toString());
      } catch {
        send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } });
        pending--;
        return;
      }
      const parsed = rpc.safeParse(raw);
      if (!parsed.success) {
        send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } });
        pending--;
        return;
      }
      const message = parsed.data;
      const handle = async () => {
        try {
          if (!(await this.editor.authorized(entry))) {
            ws.close(1008, 'Access revoked');
            return;
          }
          let result: unknown = null;
          const params = message.params ?? {};
          if (message.method === 'initialize')
            result = {
              capabilities: {
                positionEncoding: 'utf-16',
                textDocumentSync: 1,
                completionProvider: { triggerCharacters: ['#', '.', '('] },
                hoverProvider: true,
                definitionProvider: true,
                documentFormattingProvider: true,
                documentSymbolProvider: true,
              },
              serverInfo: { name: 'Typstoria Tinymist proxy', version: '1' },
            };
          else if (
            ['initialized', '$/cancelRequest', 'textDocument/didClose'].includes(message.method)
          )
            result = null;
          else if (message.method === 'shutdown' || message.method === 'exit') {
            if (message.id !== undefined) send({ jsonrpc: '2.0', id: message.id, result: null });
            await this.editor.remove(entry.actor, entry.id);
            return;
          } else if (
            message.method === 'textDocument/didChange' ||
            message.method === 'textDocument/didOpen'
          ) {
            const input =
              message.method === 'textDocument/didChange'
                ? update.parse(params)
                : open.parse(params);
            const file = this.file(entry, input.textDocument.uri);
            const text =
              'contentChanges' in input ? input.contentChanges[0]!.text : input.textDocument.text;
            if (
              message.method === 'textDocument/didOpen' &&
              input.textDocument.version === file.documentVersion &&
              text === file.content
            )
              result = null;
            else {
              if (input.textDocument.version !== file.documentVersion + 1)
                throw new HttpException(
                  {
                    code: 'DOCUMENT_VERSION_CONFLICT',
                    message: 'Send the next full-document version',
                  },
                  409,
                );
              result = await this.editor.update(
                entry.actor,
                entry.id,
                file.fileId,
                file.documentVersion,
                text,
              );
            }
          } else if (methods[message.method]) {
            const file = this.file(entry, document.parse(params).textDocument.uri);
            const method = methods[message.method]!;
            const resultDto = await this.editor.query(entry.actor, entry.id, {
              fileId: file.fileId,
              documentVersion: file.documentVersion,
              method,
              ...(['completion', 'hover', 'definition'].includes(method)
                ? { position: position.parse(params.position) }
                : {}),
            });
            result = resultDto.result;
          } else {
            send({
              jsonrpc: '2.0',
              id: message.id ?? null,
              error: { code: -32601, message: 'Method is not exposed by this editor' },
            });
            return;
          }
          if (message.id !== undefined) send({ jsonrpc: '2.0', id: message.id, result });
        } catch (error) {
          const known = error instanceof HttpException;
          const body = known ? error.getResponse() : null;
          send({
            jsonrpc: '2.0',
            id: message.id ?? null,
            error: {
              code: known && error.getStatus() === 409 ? -32009 : -32602,
              message: known ? error.message : 'Invalid or unavailable editor operation',
              ...(typeof body === 'object' && body !== null ? { data: body } : {}),
            },
          });
        } finally {
          pending--;
        }
      };
      if (['textDocument/didChange', 'textDocument/didOpen'].includes(message.method))
        changes = changes.then(handle, handle);
      else void changes.then(handle, handle);
    });
    ws.on('close', () => {
      entry.send = undefined;
      entry.closeSocket = undefined;
      void this.editor.disconnected(entry).catch(() => undefined);
    });
    ws.on('error', () => ws.terminate());
  }
  private file(entry: EditorEntry, uri: string) {
    const file = [...entry.files.values()].find(
      (f) => editorUri(entry.id, f.fileId) === uri && f.contentKind === 'text',
    );
    if (!file) throw new HttpException('File is outside this editor workspace', 404);
    return file;
  }
}
