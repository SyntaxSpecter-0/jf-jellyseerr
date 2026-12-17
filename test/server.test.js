// Runs server.js against a fake `jf` (JellyFrame's API) - no Jellyfin needed.
// Run: node --test test/
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const TOKEN = 'a'.repeat(32);
const JF_ID = 'b2da212791784bf8bfe98ec8f6cb5555';

// Loads a fresh server.js. `world` is what the fake Jellyfin / Jellyseerr answer.
function load(world = {}) {
    const w = Object.assign({
        jellyfinUser: { Id: JF_ID, Name: 'bob', Policy: { IsAdministrator: false } },
        seerrUsers: [{ id: 7, jellyfinUserId: JF_ID, jellyfinUsername: 'bob', permissions: 0 }],
        seerrDown: false,
        vars: { JELLYSEERR_URL: 'http://seerr', JELLYSEERR_API_KEY: 'k', JELLYFIN_URL: 'http://jf' },
        responses: {},
        calls: [],
        toasts: [],
        messages: [],
        notifyResult: 1,
        sessions: []
    }, world);
    const routes = { get: {}, post: {} };
    const cache = new Map();
    const reply = (status, obj) => ({ ok: status < 300, status, body: JSON.stringify(obj) });
    const jf = {
        vars: w.vars,
        log: { info() {}, warn() {}, error() {} },
        onStart() {},
        cache: { get: k => (cache.has(k) ? cache.get(k) : null), set: (k, v) => cache.set(k, v) },
        routes: { get: (p, h) => (routes.get[p] = h), post: (p, h) => (routes.post[p] = h) },
        jellyfin: {
            notify: (userId, payload) => {
                w.toasts.push({ userId, title: payload.title, body: payload.body, type: payload.type });
                return w.notifyResult;
            },
            getSessionsForUser: userId => w.sessions.filter(s => s.userId === userId),
            sendMessageToSession: (sessionId, title, text, timeoutMs) =>
                w.messages.push({ sessionId, title, text, timeoutMs })
        },
        http: {
            get(url, opts) {
                w.calls.push({ method: 'GET', url, headers: opts.headers });
                if (url === 'http://jf/Users/Me') {
                    const h = opts.headers;
                    const ok = w.jellyfinUser && /Token="([^"]+)"/.exec(h.Authorization || '') &&
                        /Token="([^"]+)"/.exec(h.Authorization)[1] === TOKEN;
                    return ok ? reply(200, w.jellyfinUser) : reply(401, {});
                }
                if (w.seerrDown) return reply(500, { message: 'down' });
                if (url.startsWith('http://seerr/api/v1/user?')) {
                    const skip = Number(/skip=(\d+)/.exec(url)[1]);
                    return reply(200, { results: w.seerrUsers.slice(skip, skip + 100) });
                }
                for (const [prefix, body] of Object.entries(w.responses)) {
                    if (url.startsWith('http://seerr' + prefix)) return reply(200, body);
                }
                return reply(200, { results: [] });
            },
            post(url, body, opts) {
                w.calls.push({ method: 'POST', url, body: body ? JSON.parse(body) : null, headers: opts.headers });
                return reply(200, { id: 1 });
            },
            delete(url, opts) {
                w.calls.push({ method: 'DELETE', url, headers: opts.headers });
                return reply(200, {});
            }
        }
    };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8'), { jf });
    return { routes, w };
}

// Calls a route handler the way JellyFrame would and returns { status, body }
function call(server, method, route, { headers = { 'X-Emby-Token': TOKEN }, query = {}, body, params = {} } = {}) {
    let out;
    const res = {
        status(c) { this.code = c; return this; },
        json(b) { out = { status: this.code || 200, body: JSON.parse(JSON.stringify(b)) }; return out; }
    };
    server.routes[method][route]({ headers, query, body, pathParams: params }, res);
    return out;
}

const asManager = { jellyfinUser: { Id: JF_ID, Name: 'bob', Policy: { IsAdministrator: true } } };

test('auth: no token, malformed token and bad token are all 401', () => {
    const s = load();
    assert.strictEqual(call(s, 'get', '/me', { headers: {} }).status, 401);
    const before = s.w.calls.length;
    assert.strictEqual(call(s, 'get', '/me', { headers: { 'X-Emby-Token': 'x"y' } }).status, 401);
    assert.strictEqual(s.w.calls.length, before, 'malformed token must not reach Jellyfin');
    assert.strictEqual(call(s, 'get', '/me', { headers: { 'X-Emby-Token': 'b'.repeat(32) } }).status, 401);
});

test('auth: works with X-Emby-Token or Authorization, and sends both to Jellyfin', () => {
    const s = load();
    assert.strictEqual(call(s, 'get', '/me').status, 200);
    assert.strictEqual(call(s, 'get', '/me', { headers: { Authorization: `MediaBrowser Token="${TOKEN}"` } }).status, 200);
    const me = s.w.calls.find(c => c.url === 'http://jf/Users/Me');
    assert.ok(me.headers.Authorization.includes(`Token="${TOKEN}"`));
    assert.strictEqual(me.headers['X-Emby-Token'], TOKEN);
});

test('user mapping: the linked Jellyfin id wins over a name match, even on a later page', () => {
    const decoys = Array.from({ length: 100 }, (_, i) => ({ id: 100 + i, jellyfinUsername: 'someone' + i, permissions: 0 }));
    decoys[0] = { id: 99, jellyfinUsername: 'bob', permissions: 2 }; // same name, no linked id
    const s = load({ seerrUsers: decoys.concat([{ id: 7, jellyfinUserId: JF_ID, jellyfinUsername: 'bob', permissions: 0 }]) });
    const me = call(s, 'get', '/me').body;
    assert.strictEqual(me.seerrUserId, 7);
    assert.strictEqual(me.canManage, false);
});

test('user mapping: a same-name account linked to a DIFFERENT Jellyfin user is not inherited', () => {
    const s = load({ seerrUsers: [{ id: 1, jellyfinUserId: 'f'.repeat(32), jellyfinUsername: 'bob', permissions: 2 }] });
    const me = call(s, 'get', '/me').body;
    assert.strictEqual(me.hasSeerrAccount, false);
    assert.strictEqual(me.canManage, false);
});

test('user mapping: name fallback still works for an unlinked account', () => {
    const s = load({ seerrUsers: [{ id: 3, jellyfinUsername: 'Bob', permissions: 0 }] });
    assert.strictEqual(call(s, 'get', '/me').body.seerrUserId, 3);
});

test('a Jellyseerr outage is a 502, not "no account"', () => {
    const s = load({ seerrDown: true });
    const r = call(s, 'get', '/me');
    assert.strictEqual(r.status, 502);
    assert.match(r.body.error, /unreachable/i);
});

test('title detail hides other users\' details', () => {
    const s = load({
        responses: {
            '/api/v1/movie/550': {
                id: 550,
                mediaInfo: {
                    status: 3,
                    issues: [{ createdBy: { email: 'x@y.z' } }],
                    requests: [{ id: 5, status: 1, seasons: [], requestedBy: { id: 2, displayName: 'Ann', email: 'ann@example.com', permissions: 2 }, modifiedBy: { email: 'm@example.com' } }]
                }
            }
        }
    });
    const r = call(s, 'get', '/movie/:id', { params: { id: '550' } });
    const text = JSON.stringify(r.body);
    assert.ok(!text.includes('@'), 'no email may reach the browser');
    assert.ok(!text.includes('permissions'));
    assert.deepStrictEqual(r.body.mediaInfo.requests[0].requestedBy, { id: 2, displayName: 'Ann' });
    assert.strictEqual(r.body.mediaInfo.requests[0].status, 1);
});

test('request: acts as the viewer, no userId in the body, seasons arrive as a plain array', () => {
    const s = load();
    const arrayLike = { length: 2, 0: 2, 1: 3 }; // how Jint can hand arrays over
    const r = call(s, 'post', '/request', { body: { mediaType: 'tv', mediaId: 5, seasons: arrayLike } });
    assert.strictEqual(r.status, 200);
    const post = s.w.calls.find(c => c.method === 'POST' && c.url.endsWith('/api/v1/request'));
    assert.deepStrictEqual(post.body, { mediaType: 'tv', mediaId: 5, seasons: [2, 3] });
    assert.strictEqual(post.headers['X-Api-User'], '7');
});

test('request: validation', () => {
    const s = load();
    const bad = body => call(s, 'post', '/request', { body }).status;
    assert.strictEqual(bad({ mediaType: 'tv', mediaId: 5, seasons: [] }), 400);
    assert.strictEqual(bad({ mediaType: 'tv', mediaId: 5, seasons: ['x'] }), 400);
    assert.strictEqual(bad({ mediaType: 'tv', mediaId: 5 }), 400);
    assert.strictEqual(bad({ mediaType: 'book', mediaId: 5 }), 400);
    assert.strictEqual(bad({ mediaType: 'tv', mediaId: 5, seasons: 'all' }), 200);
    assert.strictEqual(bad({ mediaType: 'movie', mediaId: 5 }), 200);
});

test('discover: filters are validated and "top rated" gets a vote floor', () => {
    const s = load();
    const get = query => call(s, 'get', '/discover', { query });
    assert.strictEqual(get({ kind: 'tv', sortBy: 'revenue.desc' }).status, 400);
    assert.strictEqual(get({ kind: 'movies', genreId: '2;x' }).status, 400);
    assert.strictEqual(get({ kind: 'nope' }).status, 400);
    get({ kind: 'movies', genreId: '28', sortBy: 'vote_average.desc', minRating: '7', studioId: '2' });
    const url = s.w.calls[s.w.calls.length - 1].url;
    for (const part of ['genre=28', 'sortBy=vote_average.desc', 'voteCountGte=250', 'voteAverageGte=7', 'studio=2']) {
        assert.ok(url.includes(part), part + ' missing from ' + url);
    }
});

test('manager-only routes reject normal users, allow managers', () => {
    const user = load();
    assert.strictEqual(call(user, 'post', '/request/:id/approve', { params: { id: '1' } }).status, 403);
    assert.strictEqual(call(user, 'post', '/request/:id/retry', { params: { id: '1' } }).status, 403);
    assert.strictEqual(call(user, 'get', '/requests', { query: { scope: 'all' } }).status, 403);
    const mgr = load(asManager);
    assert.strictEqual(call(mgr, 'post', '/request/:id/retry', { params: { id: '1' } }).status, 200);
});

test('webhook: off by default, secret required, sends styled request notifications', () => {
    const off = load();
    assert.strictEqual(call(off, 'post', '/webhook/jellyseerr', { headers: {}, body: {} }).status, 404);

    const vars = { JELLYSEERR_URL: 'http://seerr', JELLYSEERR_API_KEY: 'k', JELLYFIN_URL: 'http://jf', NOTIFY_ENABLED: 'true', WEBHOOK_SECRET: 'sekret' };
    const s = load({
        vars,
        responses: {
            '/api/v1/request/7': { id: 7, requestedBy: { id: 1 } },
            '/api/v1/user/1': { id: 1, jellyfinUserId: JF_ID }
        }
    });
    const hook = (auth, body) => call(s, 'post', '/webhook/jellyseerr', { headers: auth ? { Authorization: auth } : {}, body });
    const evt = {
        notification_type: 'MEDIA_AVAILABLE',
        subject: 'Show (2011)',
        request: { request_id: '7', requestedBy_email: 'bob', requestedBy_username: 'bob' }
    };
    assert.strictEqual(hook(null, evt).status, 401);
    assert.strictEqual(hook('wrong', evt).status, 401);
    assert.deepStrictEqual(hook('sekret', { notification_type: 'TEST_NOTIFICATION' }).body, { ok: true, ignored: true });
    assert.strictEqual(s.w.toasts.length, 0);
    assert.strictEqual(hook('Bearer sekret', evt).body.notified, 1);
    assert.deepStrictEqual(s.w.toasts[0], {
        userId: JF_ID,
        title: 'Request available',
        body: '"Show (2011)" is now available to watch in Jellyfin.',
        type: 'success'
    });
    assert.ok(s.w.calls.some(c => c.url.includes('/api/v1/user?') && c.url.includes('q=bob')),
        'Jellyseerr 2.7.3 requester must be resolved from its webhook identity');
    // approved / declined get their own wording; other event types stay silent
    hook('sekret', Object.assign({}, evt, { notification_type: 'MEDIA_DECLINED' }));
    assert.deepStrictEqual([s.w.toasts[1].title, s.w.toasts[1].body, s.w.toasts[1].type],
        ['Request declined', 'Your request for "Show (2011)" was declined by an admin.', 'error']);
    hook('sekret', Object.assign({}, evt, { notification_type: 'MEDIA_APPROVED' }));
    assert.deepStrictEqual([s.w.toasts[2].title, s.w.toasts[2].body, s.w.toasts[2].type],
        ['Request approved', 'Your request for "Show (2011)" was approved and is being sent to your media manager.', 'info']);
    const before = s.w.toasts.length;
    assert.strictEqual(hook('sekret', Object.assign({}, evt, { notification_type: 'MEDIA_FAILED' })).body.ignored, true);
    assert.strictEqual(s.w.toasts.length, before);
});

test('webhook: falls back to Jellyfin session messages when JellyFrame reports no sockets', () => {
    const vars = { JELLYSEERR_URL: 'http://seerr', JELLYSEERR_API_KEY: 'k', JELLYFIN_URL: 'http://jf', NOTIFY_ENABLED: 'true', WEBHOOK_SECRET: 'sekret' };
    const s = load({ vars, notifyResult: 0, sessions: [{ id: 'session-1', userId: JF_ID }] });
    const result = call(s, 'post', '/webhook/jellyseerr', {
        headers: { Authorization: 'sekret' },
        body: {
            notification_type: 'MEDIA_APPROVED',
            subject: 'Show (2011)',
            request: { request_id: '7', requestedBy_username: 'bob' }
        }
    });
    assert.strictEqual(result.body.notified, 1);
    assert.deepStrictEqual(s.w.messages[0], {
        sessionId: 'session-1',
        title: 'Request approved',
        text: 'Your request for "Show (2011)" was approved and is being sent to your media manager.',
        timeoutMs: 5000
    });
});

test('person: filmography route validates the id and proxies combined credits', () => {
    const s = load({ responses: { '/api/v1/person/31/combined_credits': { cast: [{ id: 13, mediaType: 'movie', title: 'Forrest Gump' }] } } });
    assert.strictEqual(call(s, 'get', '/person/:id', { params: { id: '31/../x' } }).status, 400);
    const r = call(s, 'get', '/person/:id', { params: { id: '31' } });
    assert.strictEqual(r.body.cast[0].title, 'Forrest Gump');
    assert.strictEqual(call(s, 'get', '/person/:id', { params: { id: '31' }, headers: {} }).status, 401);
});
