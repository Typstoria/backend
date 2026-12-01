import { createHash } from 'node:crypto';
import { gitBlobSha } from '../../src/modules/backup/github-api';
type TreeEntry = { path: string; sha: string; type: 'blob' | 'tree' };
export class FakeGithub {
  readonly requests: {
    url: string;
    method: string;
    body: Record<string, unknown>;
    authorization: string;
  }[] = [];
  readonly refs = new Map<string, string>();
  readonly blobs = new Map<string, Buffer>();
  readonly trees = new Map<string, TreeEntry[]>();
  readonly commits = new Map<string, Record<string, unknown>>();
  readonly published: string[] = [];
  installationAllowed = true;
  privateRepository = true;
  pushAllowed = true;
  failAfterPublish = false;
  onCommit?: () => Promise<void>;
  onAdvance?: () => Promise<void>;
  blobUploads = 0;
  private serial = 0;
  readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const headers = new Headers(init?.headers);
    this.requests.push({ url, method, body, authorization: headers.get('authorization') ?? '' });
    const json = (value: unknown, status = 200) =>
      new Response(JSON.stringify(value), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
    const repo = {
      id: 5000000000,
      node_id: 'R_backup',
      full_name: 'owner/backup',
      private: this.privateRepository,
      default_branch: 'main',
      permissions: { push: this.pushAllowed, admin: false },
    };
    if (url === 'https://github.com/login/oauth/access_token')
      return json({
        access_token: 'ghu-user-' + ++this.serial,
        refresh_token: 'ghr-refresh-' + this.serial,
        expires_in: 28800,
        refresh_token_expires_in: 15552000,
      });
    if (url === 'https://api.github.com/user') return json({ id: 99, login: 'github-owner' });
    if (url.startsWith('https://api.github.com/user/installations?'))
      return json({
        installations: this.installationAllowed ? [{ id: 100, app_id: 1, suspended_at: null }] : [],
      });
    if (url === 'https://api.github.com/user/installations/100/repositories?per_page=100&page=1')
      return json({ repositories: [repo] });
    if (url === 'https://api.github.com/app/installations/100/access_tokens')
      return json({ token: 'ghs-installation-token' });
    if (url === 'https://api.github.com/repositories/5000000000') return json(repo);
    if (url.includes('/branches?')) return json([...this.refs.keys()].map((name) => ({ name })));
    const commitId = /\/git\/commits\/([a-f0-9]{40})$/.exec(url)?.[1];
    if (commitId) {
      const commit = this.commits.get(commitId);
      return commit ? json({ tree: { sha: commit.tree } }) : json({}, 404);
    }
    const treeId = /\/git\/trees\/([a-f0-9]{40})$/.exec(url)?.[1];
    if (treeId) {
      const tree = this.trees.get(treeId);
      return tree ? json({ tree, truncated: false }) : json({}, 404);
    }
    const branch = /\/git\/ref\/heads\/(.*)$/.exec(url)?.[1];
    if (branch) {
      const value = this.refs.get(decodeURIComponent(branch));
      return value ? json({ object: { sha: value } }) : json({}, 404);
    }
    if (url.endsWith('/git/blobs')) {
      const bytes = Buffer.from(body.content as string, 'base64'),
        sha = gitBlobSha(bytes);
      this.blobs.set(sha, bytes);
      this.blobUploads++;
      return json({ sha });
    }
    if (url.endsWith('/git/trees')) {
      const changes = body.tree as TreeEntry[];
      const base = body.base_tree ? this.trees.get(String(body.base_tree)) : [];
      if (!base) return json({}, 422);
      const entries = new Map(base.map((entry) => [entry.path, entry]));
      for (const entry of changes) {
        if (!(entry.type === 'tree' ? this.trees : this.blobs).has(entry.sha)) return json({}, 422);
        entries.set(entry.path, entry);
      }
      const tree = [...entries.values()];
      const sha = createHash('sha1').update(JSON.stringify(tree)).digest('hex');
      this.trees.set(sha, tree);
      return json({ sha });
    }
    if (url.endsWith('/git/commits')) {
      await this.onCommit?.();
      const sha = createHash('sha1').update(JSON.stringify(body)).digest('hex');
      this.commits.set(sha, body);
      return json({ sha });
    }
    if (url === 'https://api.github.com/graphql') {
      await this.onAdvance?.();
      const variables = body.variables as {
        input: {
          refUpdates: { name: string; beforeOid: string; afterOid: string; force: boolean }[];
        };
      };
      const update = variables.input.refUpdates[0]!;
      const name = update.name.replace(/^refs\/heads\//, '');
      if (update.force || update.beforeOid !== (this.refs.get(name) ?? '0'.repeat(40)))
        return json({ errors: [{ type: 'UNPROCESSABLE', message: 'Ref changed' }] });
      const commit = this.commits.get(update.afterOid);
      if (!commit) return json({ errors: [{ type: 'NOT_FOUND' }] });
      const parents = commit.parents as string[];
      if (this.refs.has(name) && parents[0] !== this.refs.get(name))
        return json({ errors: [{ type: 'UNPROCESSABLE' }] });
      this.refs.set(name, update.afterOid);
      this.published.push(update.afterOid);
      if (this.failAfterPublish) {
        this.failAfterPublish = false;
        throw new TypeError('Lost reply after successful GitHub write');
      }
      return json({ data: { updateRefs: { clientMutationId: update.afterOid } } });
    }
    if (url.startsWith('https://api.github.com/applications/') && method === 'DELETE')
      return new Response(null, { status: 204 });
    throw new Error('Unexpected GitHub request: ' + url);
  };
  contents(commitSha: string) {
    const commit = this.commits.get(commitSha)!;
    const files = new Map<string, Buffer>();
    const visit = (tree: string, prefix = '') => {
      for (const entry of this.trees.get(tree)!) {
        if (entry.type === 'tree') visit(entry.sha, prefix + entry.path + '/');
        else files.set(prefix + entry.path, this.blobs.get(entry.sha)!);
      }
    };
    visit(String(commit.tree));
    return files;
  }
}
