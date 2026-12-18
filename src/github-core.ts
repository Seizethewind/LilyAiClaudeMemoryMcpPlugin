/**
 * The GitHub REST helper and the guard rails every GitHub tool shares: reads follow ALLOWED_REPOS,
 * writes follow WRITE_REPOS, direct writes to a default branch are refused unless explicitly allowed.
 * Moved out of server.ts as is; createGithubCore takes the settings it needs.
 *
 * GITHUB_TOKEN may hold one token or several separated by commas ("github_pat_a,github_pat_b").
 * Fine-grained tokens are tied to one owner and a set of repositories, so unlike the API-key pools
 * (Tavily, PandaStack) these are NOT rotated round robin. Instead:
 *  - Every call tries the token that last worked for that repository, then the one that last worked
 *    for that owner, then the rest in the order they are listed (the first token is the default).
 *  - A token that cannot reach the repository (401/403/404) is skipped and the next one is tried.
 *    GitHub rejects such a call before anything changes, so moving on is safe for writes too.
 *  - A token that is rejected outright (401) rests 10 minutes; one that hit a rate limit (429, or 403
 *    with Retry-After / x-ratelimit-remaining: 0) rests until the limit should have cleared.
 *  - Anything else (a 422, a 5xx, a timeout) is returned as it is and never retried on another token.
 * Tokens never appear in results, errors or logs; slots are shown as "token 2/3".
 */
import * as https from 'node:https';
import { parseKeys, clamp } from './pandastack/client';

export type GithubCore = ReturnType<typeof createGithubCore>;

type GithubResponse = { status: number; body: any; headers?: any };
type GithubRequest = (method: string, path: string, body?: any) => Promise<GithubResponse>;
/** One call with one specific token (replaceable in tests). */
type GithubSend = (token: string, method: string, path: string, body?: any) => Promise<GithubResponse>;

export function createGithubCore(cfg: {
  token: string | undefined;
  allowedRepos: Set<string>;
  writeRepos: Set<string>;
  allowDefaultBranchWrites: boolean;
  request?: GithubRequest;
  send?: GithubSend;
  now?: () => number;
}) {
  const TOKENS = parseKeys(cfg.token);
  const ALLOWED_REPOS = cfg.allowedRepos;
  const WRITE_REPOS = cfg.writeRepos;
  const ALLOW_DEFAULT_BRANCH_WRITES = cfg.allowDefaultBranchWrites;
  const now = cfg.now || Date.now;

  // ---------------------------------------------------------------------------
  // GitHub REST API helper
  // ---------------------------------------------------------------------------

  function realGithubSend(token: string, method, path, body?): Promise<GithubResponse> {
    return new Promise<GithubResponse>((resolve, reject) => {
      const data = body ? JSON.stringify(body) : null;
      const req = https.request(
        {
          hostname: 'api.github.com',
          path,
          method,
          headers: {
            'User-Agent': 'lily-github-mcp-bridge',
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
          },
        },
        (res) => {
          let raw = '';
          res.on('data', (chunk) => (raw += chunk));
          res.on('end', () => {
            let parsed: any = null;
            try {
              parsed = raw ? JSON.parse(raw) : null;
            } catch (e) {
              parsed = raw;
            }
            resolve({ status: res.statusCode as number, body: parsed, headers: res.headers });
          });
        }
      );
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });
  }

  const send: GithubSend = cfg.send || realGithubSend;

  // ---------------------------------------------------------------------------
  // Token choice (one or many)
  // ---------------------------------------------------------------------------

  const restUntil: number[] = TOKENS.map(() => 0);
  const stats = TOKENS.map(() => ({ calls: 0, failures: 0, lastStatus: null as number | null }));
  const repoHint = new Map<string, number>(); // "owner/repo" -> token that last worked
  const ownerHint = new Map<string, number>(); // "owner" -> token that last worked
  const HINT_LIMIT = 2000;

  function remember(map: Map<string, number>, key: string, i: number) {
    if (!map.has(key) && map.size >= HINT_LIMIT) map.delete(map.keys().next().value as string);
    map.set(key, i);
  }

  function scopeOf(path: string): { owner: string; repo: string } | null {
    const m = /^\/repos\/([^/?#]+)\/([^/?#]+)/.exec(path);
    return m ? { owner: m[1].toLowerCase(), repo: m[2].toLowerCase() } : null;
  }

  /** Hinted tokens first, then the rest in listed order; tokens that are resting go last, soonest-ready first. */
  function tokenOrder(scope: { owner: string; repo: string } | null): number[] {
    const order: number[] = [];
    const add = (i: number | undefined) => {
      if (i !== undefined && !order.includes(i)) order.push(i);
    };
    if (scope) {
      add(repoHint.get(`${scope.owner}/${scope.repo}`));
      add(ownerHint.get(scope.owner));
    }
    for (let i = 0; i < TOKENS.length; i++) add(i);
    const t = now();
    const ready = order.filter((i) => restUntil[i] <= t);
    const resting = order.filter((i) => restUntil[i] > t).sort((a, b) => restUntil[a] - restUntil[b]);
    return [...ready, ...resting];
  }

  /** Seconds a token should rest after this response: 0 when it was not a rate limit. */
  function rateLimitRest(res: GithubResponse): number {
    const h = res.headers || {};
    const retry = Number(h['retry-after']);
    if (retry > 0) return clamp(Math.ceil(retry), 5, 3600);
    if (String(h['x-ratelimit-remaining']) === '0') {
      const reset = Number(h['x-ratelimit-reset']);
      return reset > 0 ? clamp(Math.ceil(reset - now() / 1000), 5, 3600) : 60;
    }
    return res.status === 429 ? 60 : 0;
  }

  async function githubRequestWithTokens(method: string, path: string, body?: any): Promise<GithubResponse> {
    if (!TOKENS.length) {
      const err: any = new Error('GITHUB_TOKEN has no usable token: set one fine-grained token, or several separated by commas.');
      err.isToolError = true;
      throw err;
    }
    const scope = scopeOf(path);
    const order = tokenOrder(scope);
    let firstAnswer: GithubResponse | null = null; // what the most likely token said
    let firstUseful: GithubResponse | null = null; // the first answer that was not a plain "bad token"
    for (let n = 0; n < order.length; n++) {
      const i = order[n];
      const res = await send(TOKENS[i], method, path, body);
      stats[i].calls++;
      stats[i].lastStatus = res.status;
      if (!firstAnswer) firstAnswer = res;
      if (res.status !== 401 && !firstUseful) firstUseful = res;

      const s = res.status;
      const limited = s === 429 || (s === 403 && rateLimitRest(res) > 0);
      const cannotReach = s === 401 || s === 403 || s === 404 || s === 429;
      if (!cannotReach) {
        // The token reached the repository (success, conflict, validation error, ...): keep using it there.
        if (s < 400 || s === 409 || s === 422) {
          if (scope) {
            remember(repoHint, `${scope.owner}/${scope.repo}`, i);
            remember(ownerHint, scope.owner, i);
          }
        } else if (s >= 400) stats[i].failures++;
        return res;
      }
      stats[i].failures++;
      if (s === 401) restUntil[i] = now() + 600 * 1000;
      else if (limited) restUntil[i] = now() + rateLimitRest(res) * 1000;
    }
    // Every token was turned away: report the most informative answer.
    return (firstUseful || firstAnswer) as GithubResponse;
  }

  // `request` can be replaced (tests); by default it talks to api.github.com with the configured token(s).
  const githubRequest: GithubRequest = cfg.request || githubRequestWithTokens;

  /** Per-token state for status output. Never contains a token; slots only. */
  function githubTokenStatus() {
    const t = now();
    return TOKENS.map((_, i) => ({
      token_slot: i + 1,
      state: restUntil[i] > t ? 'resting' : 'ready',
      resting_for_seconds: restUntil[i] > t ? Math.ceil((restUntil[i] - t) / 1000) : 0,
      calls: stats[i].calls,
      failures: stats[i].failures,
      last_status: stats[i].lastStatus,
    }));
  }

  if (!cfg.request && !cfg.send) {
    if (TOKENS.length > 1) console.log(`[github] ${TOKENS.length} tokens configured: the first is the default, a token that cannot reach a repository is skipped.`);
    else if (!TOKENS.length) console.warn('[github] GITHUB_TOKEN has no usable token; GitHub calls will fail until one is set.');
  }

  // Exact "owner/repo" match, org-wide "owner/*" match, or global "*" match.
  function repoListAllows(list: Set<string>, owner, repo) {
    return list.has(`${owner}/${repo}`) || list.has(`${owner}/*`) || list.has('*');
  }

  function assertRepoAllowed(owner, repo) {
    const key = `${owner}/${repo}`;
    if (!repoListAllows(ALLOWED_REPOS, owner, repo)) {
      const err: any = new Error(`Repo "${key}" is not in ALLOWED_REPOS for this bridge.`);
      err.isToolError = true;
      throw err;
    }
  }

  // Default branch per repo, cached briefly so a burst of writes costs one lookup.
  const defaultBranchCache = new Map<string, { branch: string; at: number }>();
  const DEFAULT_BRANCH_TTL_MS = 5 * 60 * 1000;

  async function getDefaultBranch(owner, repo): Promise<string> {
    const key = `${owner}/${repo}`.toLowerCase();
    const hit = defaultBranchCache.get(key);
    if (hit && Date.now() - hit.at < DEFAULT_BRANCH_TTL_MS) return hit.branch;
    const res = await githubRequest('GET', `/repos/${owner}/${repo}`);
    if (res.status >= 400) throw new Error(`GitHub error ${res.status}: ${JSON.stringify(res.body)}`);
    defaultBranchCache.set(key, { branch: res.body.default_branch, at: Date.now() });
    return res.body.default_branch;
  }

  // Gate for every tool that changes a repo. Commits and deletes pass their
  // `branch` so direct writes to the default branch can be refused (a missing
  // branch means GitHub would use the default branch, so it is refused too).
  // Pass `null` for writes that don't commit to a branch (create_branch).
  async function assertWriteAllowed(owner, repo, branch: string | null | undefined) {
    assertRepoAllowed(owner, repo);
    const key = `${owner}/${repo}`;
    if (!repoListAllows(WRITE_REPOS, owner, repo)) {
      const err: any = new Error(`Repo "${key}" is read-only: it is not in WRITE_REPOS for this bridge.`);
      err.isToolError = true;
      throw err;
    }
    if (branch === null || ALLOW_DEFAULT_BRANCH_WRITES) return;
    const def = await getDefaultBranch(owner, repo);
    if (!branch || String(branch) === def) {
      const err: any = new Error(
        `Direct writes to the default branch "${def}" of ${key} are blocked. Create a branch (create_branch), commit there, and open a pull request. ` +
          `(Set ALLOW_DEFAULT_BRANCH_WRITES=true on the server to allow this.)`
      );
      err.isToolError = true;
      throw err;
    }
  }

  // Encode a repo file path for use in a GitHub contents API URL. Each segment
  // is encoded on its own so "/" separators are preserved (encoding the whole
  // path would turn "src/foo.js" into "src%2Ffoo.js", which GitHub rejects).
  // Leading/trailing slashes are stripped; an empty path means the repo root.
  function encodePath(p) {
    return String(p || '')
      .split('/')
      .filter(Boolean)
      .map(encodeURIComponent)
      .join('/');
  }


  function downloadTail(url: string, maxBytes: number): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const req = https.get(url, { headers: { 'User-Agent': 'lily-github-mcp-bridge' } }, (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`log download failed: HTTP ${res.statusCode}`));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c) => {
          chunks.push(c);
          size += c.length;
          while (size - chunks[0].length >= maxBytes) size -= chunks.shift()!.length; // keep only the tail
        });
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8').slice(-maxBytes)));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.setTimeout(30_000, () => req.destroy(new Error('log download timed out')));
    });
  }

  return { githubRequest, repoListAllows, assertRepoAllowed, getDefaultBranch, assertWriteAllowed, encodePath, downloadTail, githubTokenStatus, tokenCount: TOKENS.length };
}
