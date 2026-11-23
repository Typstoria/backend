import { createHash, randomUUID } from 'node:crypto';
import { HttpException, Injectable, type OnModuleDestroy } from '@nestjs/common';
import type { Response } from 'express';
import { DataSource } from 'typeorm';
import type { UserActor } from '../../../common/actor/actor';
import { requireWeb } from '../../../common/actor/access-policy';
import { SessionService } from '../../identity/application/session.service';
import { ProjectsService } from './projects.service';

interface Frame {
  id: string;
  data: { projectId: number; revisionId: number };
}
interface Recent {
  hash: string;
  frames: Frame[];
  usedAt: number;
}

/** Notifications are hints to refetch REST state; bounded in-memory replay avoids a second durable event store. */
@Injectable()
export class ProjectEvents implements OnModuleDestroy {
  private readonly epoch = randomUUID();
  private sequence = 0;
  private readonly recent = new Map<number, Recent>();
  private readonly responses = new Set<Response>();
  private readonly owners = new Map<number, number>();
  constructor(
    private readonly db: DataSource,
    private readonly projects: ProjectsService,
    private readonly sessions: SessionService,
  ) {}
  onModuleDestroy() {
    for (const response of this.responses) response.end();
    this.recent.clear();
  }
  async open(
    actor: UserActor,
    token: string,
    projectId: number,
    lastEventId: string | undefined,
    response: Response,
  ): Promise<void> {
    requireWeb(actor);
    await this.projects.ownedProject(this.db.manager, actor, projectId);
    if (this.responses.size >= 32 || (this.owners.get(actor.userId) ?? 0) >= 2)
      throw new HttpException(
        {
          code: 'EVENT_STREAM_QUOTA',
          message: 'At most two streams per owner and 32 per API instance',
        },
        429,
      );
    this.responses.add(response);
    this.owners.set(actor.userId, (this.owners.get(actor.userId) ?? 0) + 1);
    let closed = false,
      busy = false,
      timer: NodeJS.Timeout | undefined,
      lifetime: NodeJS.Timeout | undefined,
      lastPing = Date.now(),
      lastId: string | undefined;
    const close = (endResponse = true) => {
      if (closed) return;
      closed = true;
      if (timer) clearInterval(timer);
      if (lifetime) clearTimeout(lifetime);
      this.responses.delete(response);
      const count = (this.owners.get(actor.userId) ?? 1) - 1;
      if (count) this.owners.set(actor.userId, count);
      else this.owners.delete(actor.userId);
      if (endResponse) response.end();
    };
    response.once('close', close);
    response.once('error', () => close());
    const send = (frame: Frame, reset = false) => {
      if (closed || response.writableEnded) return;
      if (response.writableLength > 65536) {
        close();
        return;
      }
      if (
        !response.write(
          `id: ${frame.id}\nevent: project.changed\ndata: ${JSON.stringify({ ...frame.data, ...(reset ? { reset: true } : {}) })}\n\n`,
        )
      )
        close();
      lastId = frame.id;
    };
    try {
      const initial = await this.frame(actor, projectId);
      if (closed) return;
      response.setHeader('Content-Type', 'text/event-stream');
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader('X-Accel-Buffering', 'no');
      response.setHeader('Connection', 'keep-alive');
      response.flushHeaders();
      const index = lastEventId
        ? initial.frames.findIndex((frame) => frame.id === lastEventId)
        : -1;
      if (index < 0) send(initial.frames.at(-1)!, true);
      else {
        lastId = lastEventId;
        for (const frame of initial.frames.slice(index + 1)) send(frame);
        if (!closed) response.write(': connected\n\n');
      }
      if (closed) return;
      timer = setInterval(() => {
        if (busy || closed) return;
        busy = true;
        void (async () => {
          const identity = await this.sessions.resolve(token);
          if (
            !identity ||
            identity.user.id !== actor.userId ||
            identity.session.id !== actor.credentialId ||
            !identity.user.emailVerifiedAt
          ) {
            close();
            return;
          }
          const current = await this.frame(actor, projectId);
          const position = current.frames.findIndex((frame) => frame.id === lastId);
          if (position < 0) send(current.frames.at(-1)!, true);
          else for (const frame of current.frames.slice(position + 1)) send(frame);
          if (!closed && Date.now() - lastPing >= 15000) {
            if (!response.write(': heartbeat\n\n')) close();
            lastPing = Date.now();
          }
        })()
          .catch(() => close())
          .finally(() => {
            busy = false;
          });
      }, 2000);
      lifetime = setTimeout(close, 3600000);
    } catch (error) {
      close(response.headersSent);
      throw error;
    }
  }
  private async frame(actor: UserActor, projectId: number): Promise<Recent> {
    const project = await this.projects.ownedProject(this.db.manager, actor, projectId);
    // Counts detect commits arriving out of ID order. Status/attempt aggregates include worker-only transitions.
    const rows: object[] = await this.db.query(
      `
      SELECT 'audit' AS kind, action AS state,count(*)::text AS count,max(id)::text AS latest,'0' AS attempt
        FROM audit_events WHERE project_id=$1 GROUP BY action
      UNION ALL SELECT 'compile',status,count(*)::text,max(id)::text,sum(attempts)::text FROM compile_jobs WHERE project_id=$1 GROUP BY status
      UNION ALL SELECT 'preview',preview_status,count(*)::text,max(id)::text,sum(preview_attempts)::text FROM compile_jobs WHERE project_id=$1 AND preview_status IS NOT NULL GROUP BY preview_status
      UNION ALL SELECT 'history',status,count(*)::text,max(revision_id)::text,sum(attempts)::text FROM git_revision_mappings WHERE project_id=$1 GROUP BY status
      UNION ALL SELECT 'material',status,count(*)::text,max(id)::text,sum(attempts)::text FROM material_versions WHERE project_id=$1 GROUP BY status
      UNION ALL SELECT 'backup',status,count(*)::text,max(id)::text,sum(attempts)::text FROM backup_runs WHERE project_id=$1 GROUP BY status
      UNION ALL SELECT 'target',enabled::text,version::text,last_number::text,COALESCE(last_commit_sha,'') FROM backup_targets WHERE project_id=$1
      ORDER BY kind,state`,
      [projectId],
    );
    const hash = createHash('sha256')
      .update(JSON.stringify([project.currentRevisionId, project.updatedAt, rows]))
      .digest('hex');
    const now = Date.now();
    for (const [id, recent] of this.recent)
      if (recent.usedAt + 300000 < now) this.recent.delete(id);
    let recent = this.recent.get(projectId);
    if (!recent) {
      if (this.recent.size >= 64) {
        const first = [...this.recent].sort((a, b) => a[1].usedAt - b[1].usedAt)[0];
        if (first) this.recent.delete(first[0]);
      }
      recent = { hash: '', frames: [], usedAt: now };
      this.recent.set(projectId, recent);
    }
    if (recent.hash !== hash) {
      recent.hash = hash;
      recent.frames.push({
        id: `${this.epoch}:${++this.sequence}`,
        data: { projectId, revisionId: project.currentRevisionId },
      });
      if (recent.frames.length > 32) recent.frames.shift();
    }
    recent.usedAt = now;
    return recent;
  }
}
