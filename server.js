// Jellyseerr Requests tab - server.js
// Runs inside Jellyfin via JellyFrame's Jint engine.
// Keeps your Jellyseerr URL and API key on the server - the browser never sees them.
// Configure JELLYSEERR_URL, JELLYSEERR_API_KEY and JELLYFIN_URL in this mod's
// settings dialog after enabling it in the Marketplace.
//
// Every route is guarded: the browser sends its Jellyfin access token in an
// X-Emby-Token / Authorization header, and we verify it against Jellyfin's own /Users/Me
// before doing anything. Requests are then made as the viewer's own
// Jellyseerr account (matched via Jellyseerr's jellyfinUserId), so quota,
// "my requests" and permissions all follow the real user instead of the one
// account that owns the shared API key.
//
// This mod is JSON-only. The tab itself is rendered by browser.js directly
// inside the Jellyfin page, so it inherits your active theme instead of
// looking like a separate site.

jf.onStart(function () {
    jf.log.info('jellyseerr-requests: started');
});

// Jellyseerr permission bits (subset): ADMIN = 2, MANAGE_REQUESTS = 16
var PERM_ADMIN = 2;
var PERM_MANAGE_REQUESTS = 16;

function trimSlash(url) {
    return (url || '').replace(/\/+$/, '');
}

function seerrBase() {
    return trimSlash(jf.vars['JELLYSEERR_URL']);
}

function jellyfinBase() {
    return trimSlash(jf.vars['JELLYFIN_URL']) || 'http://localhost:8096';
}

function isId(v) {
    return /^\d+$/.test(String(v === undefined || v === null ? '' : v));
}

// ---- Jellyseerr client ----

// Returns { ok, status, data, error }. Upstream 401/403 are reported as 502
// so the browser can't mistake "our API key was refused" for "you're not
// logged in".
//
// actAsUserId (optional): sends X-Api-User so Jellyseerr treats the call as
// coming from that user rather than from the API key's owner (the admin).
// Without it, an API-key call is the admin as far as Jellyseerr's permission
// checks go.
function seerrCall(method, path, body, actAsUserId) {
    var base = seerrBase();
    if (!base) return { ok: false, status: 500, error: 'JELLYSEERR_URL is not configured' };

    var opts = {
        headers: {
            'X-Api-Key': jf.vars['JELLYSEERR_API_KEY'] || '',
            'Content-Type': 'application/json',
            'Accept-Encoding': 'identity'
            },
        timeout: 15000
    };
    if (actAsUserId && isId(actAsUserId)) opts.headers['X-Api-User'] = String(actAsUserId);
    var resp;
    if (method === 'GET') resp = jf.http.get(base + path, opts);
    else if (method === 'DELETE') resp = jf.http['delete'](base + path, opts);
    else resp = jf.http.post(base + path, body ? JSON.stringify(body) : '', opts);

    var data = null;
    try {
        data = resp.body ? (typeof resp.json === 'function' ? resp.json() : JSON.parse(resp.body)) : null;
    } catch (e) { /* handled below */ }
    if (resp.ok && resp.body && data === null) {
        jf.log.error('jellyseerr-requests: bad JSON from Jellyseerr for ' + method + ' ' + path +
            (typeof resp.header === 'function'
                ? ' (content-type: ' + (resp.header('Content-Type') || 'unknown') +
                    ', encoding: ' + (resp.header('Content-Encoding') || 'identity') + ')'
                : ''));
        return { ok: false, status: 502, error: 'Jellyseerr returned invalid JSON' };
    }

    if (!resp.ok) {
        jf.log.error('jellyseerr-requests: ' + method + ' ' + path + ' -> ' + resp.status + ' ' + resp.body);
        var message = (data && (data.message || data.error)) || 'Jellyseerr request failed';
        var status = resp.status || 502;
        if (status === 401 || status === 403) status = 502;
        return { ok: false, status: status, error: message };
    }
    return { ok: true, status: resp.status, data: data };
}

function send(res, r) {
    if (!r.ok) return res.status(r.status).json({ error: r.error });
    return res.json(r.data === null || r.data === undefined ? {} : r.data);
}

// ---- Jellyfin auth guard ----

function headerValue(req, name) {
    var headers = req.headers;
    if (!headers) return '';
    var lower = name.toLowerCase();
    var v = headers[name] || headers[lower];
    if (v) return String(v);
    try {
        for (var k in headers) {
            if (String(k).toLowerCase() === lower) return String(headers[k]);
        }
    } catch (e) { /* headers not enumerable, give up */ }
    return '';
}

function extractToken(req) {
    var direct = headerValue(req, 'X-Emby-Token') || headerValue(req, 'X-MediaBrowser-Token');
    if (direct) return direct;
    // Jellyfin's own clients put the token inside the Authorization header
    var auth = headerValue(req, 'X-Emby-Authorization') || headerValue(req, 'Authorization');
    var m = /Token="?([^",\s]+)"?/i.exec(auth);
    return m ? m[1] : '';
}

// Returns { id, name, isAdmin } for a valid Jellyfin token, or null.
function verifyToken(token) {
    // Jellyfin tokens are 32 hex chars; refuse anything else before it reaches
    // Jellyfin, the cache, or an outgoing header.
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return null;
    var key = 'jfauth:' + token;
    var cached = jf.cache.get(key);
    if (cached) return cached.valid ? cached : null;

    // Jellyfin 12 disables the legacy X-Emby-* auth headers by default, so send
    // the standard Authorization header; the legacy one stays for 10.10/10.11.
    var resp = jf.http.get(jellyfinBase() + '/Users/Me', {
        headers: {
            'Authorization': 'MediaBrowser Client="Jellyseerr Requests", Device="Server", DeviceId="jellyseerr-requests-mod", Version="1.0", Token="' + token + '"',
            'X-Emby-Token': token
        },
        timeout: 10000
    });
    var user = null;
    if (resp.ok) {
        try {
            var me = JSON.parse(resp.body);
            if (me && me.Id) {
                user = {
                    valid: true,
                    id: String(me.Id),
                    name: me.Name || '',
                    isAdmin: !!(me.Policy && me.Policy.IsAdministrator)
                };
            }
        } catch (e) { /* fall through to invalid */ }
    } else {
        jf.log.warn('jellyseerr-requests: Jellyfin /Users/Me -> ' + resp.status + ' (check JELLYFIN_URL)');
    }

    // Cache failures briefly too so a bad token can't hammer Jellyfin
    jf.cache.set(key, user || { valid: false }, user ? 60000 : 10000);
    return user;
}

function normId(s) {
    return String(s || '').replace(/-/g, '').toLowerCase();
}

// Finds the Jellyseerr account for a Jellyfin user. Returns { id, permissions },
// null if there is none, or undefined if Jellyseerr couldn't be reached.
// The linked Jellyfin id is authoritative. The user name is only a fallback for
// accounts with no linked id: a name match on an account linked to a *different*
// Jellyfin id (deleted/re-created user) must not inherit its permissions.
function resolveSeerrUser(user) {
    var key = 'seerrUser:' + user.id;
    var cached = jf.cache.get(key);
    if (cached) return cached.id ? cached : null;

    var byId = null;
    var byName = null;
    var wantId = normId(user.id);
    var wantName = String(user.name || '').toLowerCase();
    var skip = 0;
    for (var page = 0; page < 20 && !byId; page++) {
        var r = seerrCall('GET', '/api/v1/user?take=100&skip=' + skip + '&sort=created');
        if (!r.ok) return undefined;
        var results = (r.data && r.data.results) || [];
        for (var i = 0; i < results.length; i++) {
            var u = results[i];
            if (u.jellyfinUserId) {
                if (normId(u.jellyfinUserId) === wantId) { byId = u; break; }
            } else if (!byName && wantName && String(u.jellyfinUsername || '').toLowerCase() === wantName) {
                byName = u;
            }
        }
        if (results.length < 100) break;
        skip += 100;
    }

    var found = byId || byName;
    var entry = found ? { id: found.id, permissions: found.permissions || 0 } : { id: 0 };
    jf.cache.set(key, entry, found ? 300000 : 30000);
    return found ? entry : null;
}

// Wraps a route handler: 401 unless the Jellyfin token checks out.
// ctx = { user, seerrUser (or null), canManage }
function guarded(handler) {
    return function (req, res) {
        var token = extractToken(req);
        if (!token) {
            var names = [];
            try { for (var k in req.headers) names.push(String(k)); } catch (e) { /* ignore */ }
            jf.log.warn('jellyseerr-requests: rejected request without token; headers seen: ' + names.join(','));
            return res.status(401).json({ error: 'Sign in to Jellyfin to use Requests' });
        }
        var user = verifyToken(token);
        if (!user) return res.status(401).json({ error: 'Sign in to Jellyfin to use Requests' });

        var seerrUser = resolveSeerrUser(user);
        // undefined = Jellyseerr couldn't be reached (null = reachable, no account)
        if (seerrUser === undefined) return res.status(502).json({ error: 'Jellyseerr is unreachable' });
        var perms = seerrUser ? seerrUser.permissions : 0;
        var ctx = {
            user: user,
            seerrUser: seerrUser,
            canManage: user.isAdmin || (perms & (PERM_ADMIN | PERM_MANAGE_REQUESTS)) !== 0
        };
        return handler(req, res, ctx);
    };
}

// Authenticated routes that only need the Jellyfin identity and must remain
// available even if Jellyseerr itself is temporarily offline.
function jellyfinGuarded(handler) {
    return function (req, res) {
        var token = extractToken(req);
        if (!token) return res.status(401).json({ error: 'Sign in to Jellyfin to use Requests' });
        var user = verifyToken(token);
        if (!user) return res.status(401).json({ error: 'Sign in to Jellyfin to use Requests' });
        return handler(req, res, { user: user });
    };
}

function needSeerrUser(res, ctx) {
    if (ctx.seerrUser) return true;
    res.status(403).json({
        error: 'No Jellyseerr account found for ' + ctx.user.name +
            '. Ask an admin to import Jellyfin users in Jellyseerr.'
    });
    return false;
}

// ---- Optional request notifications ----
// Jellyseerr's webhook agent POSTs here; JellyFrame sends the notification over
// the requester's active WebSocket sessions and notify-dispatcher renders it.

function notifyEnabled() {
    var v = String(jf.vars['NOTIFY_ENABLED'] || '').toLowerCase();
    return (v === 'true' || v === '1') && !!jf.vars['WEBHOOK_SECRET'];
}

function getNotificationSessions(jellyfinUserId) {
    try { return jf.jellyfin.getSessionsForUser(jellyfinUserId) || []; }
    catch (e) {
        jf.log.warn('jellyseerr-requests: could not list sessions for ' + jellyfinUserId + ': ' + e);
        return [];
    }
}

function sendNativeNotification(sessions, title, text) {
    var sent = 0;
    for (var i = 0; i < sessions.length; i++) {
        var sessionId = sessions[i].id || sessions[i].Id;
        if (!sessionId) continue;
        try {
            jf.jellyfin.sendMessageToSession(sessionId, title, text, 5000);
            sent++;
        } catch (e) {
            jf.log.warn('jellyseerr-requests: native notification failed for session ' + sessionId + ': ' + e);
        }
    }
    return sent;
}

function sendNotification(jellyfinUserId, title, text, type, id) {
    var sessions = getNotificationSessions(jellyfinUserId);
    if (!sessions.length) return 0;

    // Client mods are injected into pages, so the server learns whether this
    // user has Notification Framework from its authenticated browser heartbeat.
    // Use exactly one channel, and use Jellyfin's native message only when the
    // framework is absent or its sender cannot deliver.
    var frameworkEnabled = jf.cache.get('notificationFramework:' + jellyfinUserId) === true;
    if (frameworkEnabled) {
        try {
            var sent = jf.jellyfin.notify(jellyfinUserId, {
                title: title,
                body: text,
                type: type,
                data: { timeoutMs: 5000, notificationId: id }
            });
            // A zero count is ambiguous on some JellyFrame builds. Queue for
            // client replay instead of falling through to native: doing both
            // can display the same event twice.
            if (sent === false || sent === 0) return 0;
            if (typeof sent === 'number') return sent;
            // Some builds do not return a count even when the push succeeds.
            if (sent === null || sent === undefined || sent === true) return sessions.length;
            return 0;
        } catch (e) {
            jf.log.warn('jellyseerr-requests: JellyFrame notification failed for ' + jellyfinUserId + ': ' + e);
            return sendNativeNotification(sessions, title, text);
        }
    }

    return sendNativeNotification(sessions, title, text);
}

// Notifications that cannot reach an active Jellyfin session are saved for
// the next login. JellyFrame's persistent store is mod-scoped, so include the
// Jellyfin user id in each key and never expose the store directly to clients.
var NOTIFICATION_QUEUE_LIMIT = 50;
var NOTIFICATION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

function notificationQueueKey(userId) {
    return 'offlineNotifications:' + String(userId);
}

function persistentStoreAvailable() {
    try {
        return !!(jf.store && jf.perms && jf.perms.has('store'));
    } catch (e) { return false; }
}

function readNotificationQueue(userId) {
    var raw = jf.store.get(notificationQueueKey(userId));
    if (!raw) return [];
    var queue;
    try { queue = JSON.parse(raw); } catch (e) { return []; }
    if (!Array.isArray(queue)) return [];

    var cutoff = Date.now() - NOTIFICATION_MAX_AGE_MS;
    return queue.filter(function (item) {
        var created = item && Date.parse(item.createdAt);
        return item && item.id && created && created >= cutoff;
    }).slice(-NOTIFICATION_QUEUE_LIMIT);
}

function writeNotificationQueue(userId, queue) {
    jf.store.set(notificationQueueKey(userId), JSON.stringify(queue));
}

function queueOfflineNotification(userId, notification) {
    if (!persistentStoreAvailable()) {
        jf.log.warn('jellyseerr-requests: cannot queue offline notification; approve the store permission after updating the mod');
        return false;
    }
    try {
        var queue = readNotificationQueue(userId);
        for (var i = 0; i < queue.length; i++) {
            if (queue[i].id === notification.id) return true;
        }
        queue.push(notification);
        if (queue.length > NOTIFICATION_QUEUE_LIMIT) {
            queue = queue.slice(-NOTIFICATION_QUEUE_LIMIT);
        }
        writeNotificationQueue(userId, queue);
        return true;
    } catch (e) {
        jf.log.warn('jellyseerr-requests: failed to save offline notification: ' + e);
        return false;
    }
}

function notificationId(requestId, notificationType) {
    return 'request-' + String(requestId) + '-' + String(notificationType).toLowerCase();
}

// Jellyseerr notification_type -> styled notification shown to the requester
var NOTIFY_TYPES = {
    MEDIA_AVAILABLE: { header: 'Request available', text: '"{title}" is now available to watch in Jellyfin.', type: 'success' },
    MEDIA_PENDING: { header: 'Request submitted', text: 'Your request for "{title}" is waiting for admin approval.', type: 'info' },
    MEDIA_AUTO_APPROVED: { header: 'Request approved', text: 'Your request for "{title}" was automatically approved and is being sent to your media manager.', type: 'success' },
    MEDIA_APPROVED: { header: 'Request approved', text: 'Your request for "{title}" was approved and is being sent to your media manager.', type: 'info' },
    MEDIA_DECLINED: { header: 'Request declined', text: 'Your request for "{title}" was declined by an admin.', type: 'error' }
};

function webhookJellyfinUserId(request) {
    if (request.requestedBy_jellyfinUserId) return request.requestedBy_jellyfinUserId;

    var email = String(request.requestedBy_email || '').toLowerCase();
    var name = String(request.requestedBy_username || '').toLowerCase();
    var query = email || name;
    if (!query) return '';

    var r = seerrCall('GET', '/api/v1/user?take=20&skip=0&q=' + encodeURIComponent(query));
    var users = (r.ok && r.data && r.data.results) || [];
    for (var i = 0; i < users.length; i++) {
        var u = users[i];
        if ((email && String(u.email || '').toLowerCase() === email) ||
            (name && (String(u.displayName || '').toLowerCase() === name ||
                String(u.username || '').toLowerCase() === name ||
                String(u.jellyfinUsername || '').toLowerCase() === name))) {
            return u.jellyfinUserId || '';
        }
    }
    return '';
}

jf.routes.post('/webhook/jellyseerr', function (req, res) {
    if (!notifyEnabled()) return res.status(404).json({ error: 'Not found' });

    var auth = headerValue(req, 'Authorization');
    var secret = String(jf.vars['WEBHOOK_SECRET']);
    if (auth !== secret && auth !== 'Bearer ' + secret) {
        return res.status(401).json({ error: 'Unauthorized' });
    }

    var body = req.body || {};
    var rule = NOTIFY_TYPES[body.notification_type];
    var requestId = body.request && body.request.request_id;
    if (!rule || !isId(requestId)) return res.json({ ok: true, ignored: true });

    // Jellyseerr 2.7.3's default webhook carries the requester's email/name,
    // while newer Seerr templates may carry the linked Jellyfin id directly.
    var jfUserId = webhookJellyfinUserId(body.request);
    if (!jfUserId) {
        var requestResult = seerrCall('GET', '/api/v1/request/' + requestId);
        var requester = requestResult.ok && requestResult.data && requestResult.data.requestedBy;
        jfUserId = requester && requester.jellyfinUserId;
        if (!jfUserId && requester && isId(requester.id)) {
            var userResult = seerrCall('GET', '/api/v1/user/' + requester.id);
            jfUserId = userResult.ok && userResult.data && userResult.data.jellyfinUserId;
        }
    }
    if (!jfUserId) return res.json({ ok: true, ignored: true, reason: 'requester has no Jellyfin user' });

    var title = String(body.subject || 'the title you requested');
    var message = rule.text.replace('{title}', title);
    var id = notificationId(requestId, body.notification_type);
    var sent = sendNotification(jfUserId, rule.header, message, rule.type, id);
    var queued = false;
    if (!sent) {
        queued = queueOfflineNotification(jfUserId, {
            id: id,
            title: rule.header,
            body: message,
            type: rule.type,
            createdAt: new Date().toISOString()
        });
    }
    return res.json({ ok: true, notified: sent, queued: queued });
});

jf.routes.get('/notifications/pending', jellyfinGuarded(function (req, res, ctx) {
    if (!persistentStoreAvailable()) {
        return res.status(503).json({ error: 'Persistent notification storage is not enabled' });
    }
    try {
        var queue = readNotificationQueue(ctx.user.id);
        var renderer = req.query && req.query.renderer;
        if (renderer === 'framework') {
            writeNotificationQueue(ctx.user.id, queue);
            return res.json({ notifications: queue });
        }

        // When Notification Framework is not installed/enabled in this client,
        // replay queued items through Jellyfin's native message feature.
        var sessions = getNotificationSessions(ctx.user.id);
        if (!sessions.length) {
            return res.status(503).json({ error: 'No active Jellyfin session is ready for notification delivery' });
        }
        var delivered = {};
        var sent = 0;
        for (var i = 0; i < queue.length; i++) {
            var item = queue[i];
            var itemSent = sendNativeNotification(sessions, item.title, item.body);
            if (itemSent > 0) {
                delivered[item.id] = true;
                sent += itemSent;
            }
        }
        var remaining = queue.filter(function (item) { return !delivered[item.id]; });
        writeNotificationQueue(ctx.user.id, remaining);
        return res.json({ notifications: [], delivered: sent, pending: remaining.length });
    } catch (e) {
        jf.log.warn('jellyseerr-requests: failed to read offline notifications: ' + e);
        return res.status(500).json({ error: 'Could not read pending notifications' });
    }
}));

jf.routes.post('/notifications/capability', jellyfinGuarded(function (req, res, ctx) {
    jf.cache.set('notificationFramework:' + ctx.user.id,
        !!(req.body && req.body.frameworkEnabled === true), 90000);
    return res.json({ ok: true });
}));

jf.routes.post('/notifications/ack', jellyfinGuarded(function (req, res, ctx) {
    if (!persistentStoreAvailable()) {
        return res.status(503).json({ error: 'Persistent notification storage is not enabled' });
    }
    var ids = req.body && req.body.ids;
    if (!ids || typeof ids.length !== 'number' || ids.length > NOTIFICATION_QUEUE_LIMIT) {
        return res.status(400).json({ error: 'ids must be an array of notification ids' });
    }
    var ack = {};
    for (var i = 0; i < ids.length; i++) {
        if (typeof ids[i] === 'string' && ids[i].length <= 128) ack[ids[i]] = true;
    }
    try {
        var queue = readNotificationQueue(ctx.user.id);
        var remaining = queue.filter(function (item) { return !ack[item.id]; });
        writeNotificationQueue(ctx.user.id, remaining);
        return res.json({ ok: true, acknowledged: queue.length - remaining.length });
    } catch (e) {
        jf.log.warn('jellyseerr-requests: failed to acknowledge offline notifications: ' + e);
        return res.status(500).json({ error: 'Could not acknowledge notifications' });
    }
}));

// ---- Routes ----

// Who am I, and what can I do
jf.routes.get('/me', guarded(function (req, res, ctx) {
    return res.json({
        name: ctx.user.name,
        isAdmin: ctx.user.isAdmin,
        canManage: ctx.canManage,
        hasSeerrAccount: !!ctx.seerrUser,
        seerrUserId: ctx.seerrUser ? ctx.seerrUser.id : null
    });
}));

// Search movies / tv / people (the browser shows people as a separate row)
jf.routes.get('/search', guarded(function (req, res) {
    var q = req.query['query'] || '';
    var page = isId(req.query['page']) ? req.query['page'] : '1';
    if (!q) return res.status(400).json({ error: 'query is required' });
    return send(res, seerrCall('GET',
        '/api/v1/search?query=' + encodeURIComponent(q) + '&page=' + page + '&language=en'));
}));

// Browse feeds: trending, upcoming, or movies/tv with optional genre, sort,
// minimum rating and studio (movies) / network (tv) filters
var SORTS = {
    movies: { 'popularity.desc': 1, 'primary_release_date.desc': 1, 'vote_average.desc': 1, 'revenue.desc': 1 },
    tv: { 'popularity.desc': 1, 'first_air_date.desc': 1, 'vote_average.desc': 1 }
};

jf.routes.get('/discover', guarded(function (req, res) {
    var kind = req.query['kind'] || 'trending';
    var page = isId(req.query['page']) ? req.query['page'] : '1';
    var qs = ['page=' + page, 'language=en'];
    var path;
    switch (kind) {
        case 'trending': path = '/api/v1/discover/trending'; break;
        case 'upcoming_movies': path = '/api/v1/discover/movies/upcoming'; break;
        case 'upcoming_tv': path = '/api/v1/discover/tv/upcoming'; break;
        case 'movies':
        case 'tv':
            path = '/api/v1/discover/' + kind;
            var q = req.query;
            if (q['genreId']) {
                if (!isId(q['genreId'])) return res.status(400).json({ error: 'invalid genreId' });
                qs.push('genre=' + q['genreId']);
            }
            if (q['sortBy']) {
                if (!SORTS[kind][q['sortBy']]) return res.status(400).json({ error: 'invalid sortBy' });
                qs.push('sortBy=' + encodeURIComponent(q['sortBy']));
                // Without a vote floor, "top rated" is dominated by titles with a handful of votes
                if (q['sortBy'] === 'vote_average.desc') qs.push('voteCountGte=250');
            }
            if (q['minRating']) {
                if (!isId(q['minRating']) || parseInt(q['minRating'], 10) > 10) {
                    return res.status(400).json({ error: 'invalid minRating' });
                }
                qs.push('voteAverageGte=' + q['minRating']);
            }
            var owner = kind === 'movies' ? 'studioId' : 'networkId';
            if (q[owner]) {
                if (!isId(q[owner])) return res.status(400).json({ error: 'invalid ' + owner });
                qs.push((kind === 'movies' ? 'studio=' : 'network=') + q[owner]);
            }
            break;
        default: return res.status(400).json({ error: 'unknown kind' });
    }
    return send(res, seerrCall('GET', path + '?' + qs.join('&')));
}));

// Genre lists for the filter chips
jf.routes.get('/genres', guarded(function (req, res) {
    var type = req.query['type'] === 'tv' ? 'tv' : 'movie';
    return send(res, seerrCall('GET', '/api/v1/genres/' + type + '?language=en'));
}));

// Title detail embeds every request on the title, each with a full user object
// (email, permissions...) because we call Jellyseerr as the admin. Browsers only
// need who asked and what, so cut each requester down to id + display name.
function scrubMediaInfo(data) {
    var mi = data && data.mediaInfo;
    if (!mi) return data;
    var out = [];
    var reqs = mi.requests || [];
    for (var i = 0; i < reqs.length; i++) {
        var r = reqs[i];
        var who = r.requestedBy || {};
        out.push({
            id: r.id,
            status: r.status,
            is4k: r.is4k,
            createdAt: r.createdAt,
            seasons: r.seasons,
            requestedBy: { id: who.id, displayName: who.displayName }
        });
    }
    mi.requests = out;
    delete mi.issues;
    return data;
}

function sendDetail(res, r) {
    if (r.ok) r.data = scrubMediaInfo(r.data);
    return send(res, r);
}

// Films and shows a person appeared in (for actor search)
jf.routes.get('/person/:id', guarded(function (req, res) {
    var id = req.pathParams['id'];
    if (!isId(id)) return res.status(400).json({ error: 'id is required' });
    return send(res, seerrCall('GET', '/api/v1/person/' + id + '/combined_credits?language=en'));
}));

// TV show detail: seasons, cast, genres, videos, per-season status
jf.routes.get('/tv/:id', guarded(function (req, res) {
    var id = req.pathParams['id'];
    if (!isId(id)) return res.status(400).json({ error: 'id is required' });
    return sendDetail(res, seerrCall('GET', '/api/v1/tv/' + id + '?language=en'));
}));

// Movie detail: cast, genres, runtime, videos, status
jf.routes.get('/movie/:id', guarded(function (req, res) {
    var id = req.pathParams['id'];
    if (!isId(id)) return res.status(400).json({ error: 'id is required' });
    return sendDetail(res, seerrCall('GET', '/api/v1/movie/' + id + '?language=en'));
}));

// Requests. scope=mine -> the viewer's own; scope=all -> everyone's (managers only)
jf.routes.get('/requests', guarded(function (req, res, ctx) {
    var take = isId(req.query['take']) ? Math.min(parseInt(req.query['take'], 10), 50) : 10;
    var skip = isId(req.query['skip']) ? req.query['skip'] : '0';
    var scope = req.query['scope'] === 'all' ? 'all' : 'mine';
    // Jellyseerr has no 'declined' filter; the client filters those out of 'all'
    var filters = { all: 1, pending: 1, approved: 1, available: 1, processing: 1, completed: 1, failed: 1 };
    var filter = filters[req.query['filter']] ? req.query['filter'] : 'all';

    if (scope === 'all') {
        if (!ctx.canManage) return res.status(403).json({ error: 'Not allowed' });
        return send(res, seerrCall('GET',
            '/api/v1/request?take=' + take + '&skip=' + skip + '&filter=' + filter + '&sort=added'));
    }
    if (!needSeerrUser(res, ctx)) return;
    return send(res, seerrCall('GET',
        '/api/v1/user/' + ctx.seerrUser.id + '/requests?take=' + take + '&skip=' + skip));
}));

// Movie/TV quota for the viewing user
jf.routes.get('/quota', guarded(function (req, res, ctx) {
    if (!needSeerrUser(res, ctx)) return;
    return send(res, seerrCall('GET', '/api/v1/user/' + ctx.seerrUser.id + '/quota'));
}));

// Submit a request as the viewing user
jf.routes.post('/request', guarded(function (req, res, ctx) {
    var body = req.body;
    if (!body || (body.mediaType !== 'movie' && body.mediaType !== 'tv') || !isId(body.mediaId)) {
        return res.status(400).json({ error: 'mediaType and mediaId are required' });
    }
    if (!needSeerrUser(res, ctx)) return;

    // The request is made *as* the viewer via X-Api-User (see seerrCall), not
    // just labelled with their id in the body. Putting userId in the body only
    // changes who the request is attributed to (and whose quota applies) -
    // Jellyseerr still decides auto-approval from whoever authenticated, which
    // with the API key is the admin, so every request used to be approved
    // instantly regardless of the viewer's own permissions. Acting as the
    // viewer makes Jellyseerr apply their permissions: no Auto-Approve means
    // the request waits as Pending. (userId must NOT also be sent in the body:
    // Jellyseerr rejects that unless the caller has Manage Users/Requests.)
    var payload = {
        mediaType: body.mediaType,
        mediaId: parseInt(body.mediaId, 10)
    };
    if (body.mediaType === 'tv') {
        // req.body arrays can arrive as .NET-backed objects in Jint, where
        // Array.isArray() is false - so read them by length instead and
        // rebuild a plain array.
        var seasons = body.seasons;
        if (seasons === 'all') {
            // pass through
        } else if (seasons && typeof seasons === 'object' && typeof seasons.length === 'number') {
            var clean = [];
            for (var i = 0; i < seasons.length; i++) {
                if (!isId(seasons[i])) return res.status(400).json({ error: 'invalid season' });
                clean.push(parseInt(seasons[i], 10));
            }
            if (!clean.length) return res.status(400).json({ error: 'seasons is required for tv requests' });
            seasons = clean;
        } else {
            return res.status(400).json({ error: 'seasons is required for tv requests' });
        }
        payload.seasons = seasons;
    }
    var result = seerrCall('POST', '/api/v1/request', payload, ctx.seerrUser.id);

    // Safety net: if Jellyseerr ignored X-Api-User (e.g. an unexpected
    // version), the request would be attributed to - and approved as - the
    // admin. Say so loudly in the Jellyfin log instead of failing silently.
    if (result.ok && result.data && result.data.requestedBy &&
        result.data.requestedBy.id !== ctx.seerrUser.id) {
        jf.log.warn('jellyseerr-requests: request was attributed to Jellyseerr user ' +
            result.data.requestedBy.id + ' instead of ' + ctx.seerrUser.id +
            ' - X-Api-User may not be honoured by this Jellyseerr version');
    }
    return send(res, result);
}));

// Look up a request and check the viewer may act on it
function loadOwnRequest(res, ctx, id, adminOnly) {
    if (!isId(id)) { res.status(400).json({ error: 'id is required' }); return null; }
    if (adminOnly && !ctx.canManage) { res.status(403).json({ error: 'Not allowed' }); return null; }
    var r = seerrCall('GET', '/api/v1/request/' + id);
    if (!r.ok) { send(res, r); return null; }
    var owner = r.data && r.data.requestedBy && r.data.requestedBy.id;
    var mine = ctx.seerrUser && owner === ctx.seerrUser.id;
    if (!ctx.canManage && !mine) { res.status(403).json({ error: 'Not allowed' }); return null; }
    return r.data;
}

jf.routes.post('/request/:id/approve', guarded(function (req, res, ctx) {
    var id = req.pathParams['id'];
    if (!loadOwnRequest(res, ctx, id, true)) return;
    return send(res, seerrCall('POST', '/api/v1/request/' + id + '/approve'));
}));

jf.routes.post('/request/:id/decline', guarded(function (req, res, ctx) {
    var id = req.pathParams['id'];
    if (!loadOwnRequest(res, ctx, id, true)) return;
    return send(res, seerrCall('POST', '/api/v1/request/' + id + '/decline'));
}));

// Cancel: owners may cancel their own pending requests, managers any request
jf.routes.post('/request/:id/cancel', guarded(function (req, res, ctx) {
    var id = req.pathParams['id'];
    var existing = loadOwnRequest(res, ctx, id, false);
    if (!existing) return;
    if (!ctx.canManage && existing.status !== 1) {
        return res.status(403).json({ error: 'Only pending requests can be cancelled' });
    }
    var r = seerrCall('DELETE', '/api/v1/request/' + id);
    if (!r.ok) return send(res, r);
    return res.json({ ok: true });
}));

// Retry a failed request (Seerr; managers only)
jf.routes.post('/request/:id/retry', guarded(function (req, res, ctx) {
    var id = req.pathParams['id'];
    if (!loadOwnRequest(res, ctx, id, true)) return;
    return send(res, seerrCall('POST', '/api/v1/request/' + id + '/retry'));
}));

// Report a problem with an available title. Jellyseerr attributes API-key
// issues to the key's owner, so we tag the real reporter in the message.
jf.routes.post('/issue', guarded(function (req, res, ctx) {
    var body = req.body;
    var type = body && parseInt(body.issueType, 10);
    if (!body || !isId(body.mediaId) || !(type >= 1 && type <= 4)) {
        return res.status(400).json({ error: 'mediaId and issueType (1-4) are required' });
    }
    var message = String(body.message || '').slice(0, 1000);
    if (!message) return res.status(400).json({ error: 'message is required' });

    return send(res, seerrCall('POST', '/api/v1/issue', {
        issueType: type,
        message: '[Reported by ' + ctx.user.name + ' via Jellyfin] ' + message,
        mediaId: parseInt(body.mediaId, 10),
        problemSeason: isId(body.problemSeason) ? parseInt(body.problemSeason, 10) : 0,
        problemEpisode: 0
    }));
}));
