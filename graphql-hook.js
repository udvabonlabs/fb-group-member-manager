(() => {
  'use strict';

  if (window.__FBGMM_GQL_HOOK__) return;
  window.__FBGMM_GQL_HOOK__ = true;

  const EVENT_NAME = 'fbgmm:gql_event';

  const AUTH_KEYS = [
    'fb_dtsg', 'lsd', 'jazoest', 'av', '__user', '__rev',
    '__spin_r', '__spin_b', '__spin_t', '__a', '__req', '__hs', 'dpr', '__ccg'
  ];
  const CAPTURED_HEADER_KEYS = ['x-asbd-id', 'x-fb-lsd', 'x-fb-friendly-name'];

  const USER_ID_KEYS = new Set([
    'user_id',
    'member_id',
    'target_user_id',
    'member_profile_id',
    'profile_id',
    'removed_user_id',
    'banned_user_id',
    'blocked_user_id',
    'user_ids',
    'member_ids'
  ]);

  const FORBIDDEN_KEYS = new Set([
    'actor_id',
    'group_id',
    'client_mutation_id',
    'source',
    'viewer_id'
  ]);

  const MUTATION_NAME_RE = /(remove|ban|block).*member|member.*(remove|ban|block)|group.*(remove|ban|block)|groupscometblockuser/i;
  const NUMERIC_ID_RE = /^\d{5,}$/;

  const origFetch = window.fetch.bind(window);
  const origXhrOpen = XMLHttpRequest.prototype.open;
  const origXhrSetHeader = XMLHttpRequest.prototype.setRequestHeader;
  const origXhrSend = XMLHttpRequest.prototype.send;

  const latestAuthParams = {};
  let lastAuthEmitAt = 0;

  function emitEvent(payload) {
    try {
      document.dispatchEvent(new CustomEvent(EVENT_NAME, { detail: JSON.stringify(payload) }));
    } catch {
      // Never break Facebook's own requests
    }
  }

  function normalizeHeaders(rawHeaders) {
    const out = {};
    if (!rawHeaders) return out;
    try {
      if (typeof Headers !== 'undefined' && rawHeaders instanceof Headers) {
        for (const [k, v] of rawHeaders.entries()) {
          const lk = String(k || '').toLowerCase();
          if (CAPTURED_HEADER_KEYS.includes(lk) && v) out[lk] = String(v);
        }
      } else if (Array.isArray(rawHeaders)) {
        for (const pair of rawHeaders) {
          if (!pair || pair.length < 2) continue;
          const lk = String(pair[0] || '').toLowerCase();
          if (CAPTURED_HEADER_KEYS.includes(lk) && pair[1]) out[lk] = String(pair[1]);
        }
      } else if (typeof rawHeaders === 'object') {
        for (const [k, v] of Object.entries(rawHeaders)) {
          const lk = String(k || '').toLowerCase();
          if (CAPTURED_HEADER_KEYS.includes(lk) && v) out[lk] = String(v);
        }
      }
    } catch {
      // Ignore header parse errors
    }
    return out;
  }

  function extractParamsFromBody(body) {
    const out = {};
    if (!body) return out;

    try {
      if (typeof body === 'string') {
        const sp = new URLSearchParams(body);
        for (const [k, v] of sp.entries()) {
          out[k] = v;
        }
      } else if (body instanceof URLSearchParams) {
        for (const [k, v] of body.entries()) {
          out[k] = v;
        }
      } else if (typeof FormData !== 'undefined' && body instanceof FormData) {
        for (const [k, v] of body.entries()) {
          if (typeof v === 'string') out[k] = v;
        }
      }
    } catch {
      // Ignore unparseable bodies
    }
    return out;
  }

  function findKeyPathRecursive(obj, keyMatchFn, valueMatchFn, path = []) {
    if (!obj || typeof obj !== 'object') return null;

    if (Array.isArray(obj)) {
      for (let i = 0; i < obj.length; i++) {
        const found = findKeyPathRecursive(obj[i], keyMatchFn, valueMatchFn, path.concat(i));
        if (found) return found;
      }
      return null;
    }

    const keys = Object.keys(obj);
    for (const k of keys) {
      const lower = k.toLowerCase();
      const val = obj[k];
      if (!FORBIDDEN_KEYS.has(lower) && keyMatchFn(lower)) {
        const match = valueMatchFn(val);
        if (match) {
          return { path: path.concat(k), ...match };
        }
      }
    }

    for (const k of keys) {
      const val = obj[k];
      if (val && typeof val === 'object') {
        const found = findKeyPathRecursive(val, keyMatchFn, valueMatchFn, path.concat(k));
        if (found) return found;
      }
    }

    return null;
  }

  function findTargetUserIdPath(variables) {
    return findKeyPathRecursive(
      variables,
      (lowerKey) => USER_ID_KEYS.has(lowerKey),
      (val) => {
        if (typeof val === 'string' && NUMERIC_ID_RE.test(val)) {
          return { isArray: false, sampleId: val };
        }
        if (Array.isArray(val) && val.length === 1 && typeof val[0] === 'string' && NUMERIC_ID_RE.test(val[0])) {
          return { isArray: true, sampleId: val[0] };
        }
        return null;
      }
    );
  }

  function findExactKeyPath(obj, targetLowerKey, path = []) {
    if (!obj || typeof obj !== 'object') return null;
    if (Array.isArray(obj)) {
      for (let i = 0; i < obj.length; i++) {
        const found = findExactKeyPath(obj[i], targetLowerKey, path.concat(i));
        if (found) return found;
      }
      return null;
    }
    for (const k of Object.keys(obj)) {
      if (k.toLowerCase() === targetLowerKey) {
        return { path: path.concat(k), value: obj[k] };
      }
    }
    for (const k of Object.keys(obj)) {
      const val = obj[k];
      if (val && typeof val === 'object') {
        const found = findExactKeyPath(val, targetLowerKey, path.concat(k));
        if (found) return found;
      }
    }
    return null;
  }

  function inspectOutgoingGraphql(url, body, rawHeaders) {
    if (!url || String(url).indexOf('/api/graphql') === -1) return;

    const params = extractParamsFromBody(body);
    const headers = normalizeHeaders(rawHeaders);
    if (Object.keys(params).length === 0 && Object.keys(headers).length === 0) return;

    let authChanged = false;
    let criticalChanged = false;
    for (const key of AUTH_KEYS) {
      if (params[key] !== undefined && params[key] !== '' && latestAuthParams[key] !== params[key]) {
        latestAuthParams[key] = params[key];
        authChanged = true;
        if (key === 'fb_dtsg' || key === 'lsd') criticalChanged = true;
      }
    }
    if (headers['x-asbd-id'] && latestAuthParams.__x_asbd_id !== headers['x-asbd-id']) {
      latestAuthParams.__x_asbd_id = headers['x-asbd-id'];
      authChanged = true;
    }

    const now = Date.now();
    if (authChanged && (criticalChanged || now - lastAuthEmitAt >= 2000)) {
      lastAuthEmitAt = now;
      emitEvent({ type: 'AUTH_REFRESH', authParams: { ...latestAuthParams } });
    }

    const docId = params.doc_id || '';
    const friendlyName = params.fb_api_req_friendly_name || headers['x-fb-friendly-name'] || '';
    const varsRaw = params.variables || '';

    if (!docId || !friendlyName || !varsRaw) return;
    if (/query$/i.test(friendlyName)) return;
    if (!MUTATION_NAME_RE.test(friendlyName)) return;

    let variables;
    try {
      variables = JSON.parse(varsRaw);
    } catch {
      return;
    }

    const userIdMatch = findTargetUserIdPath(variables);
    if (!userIdMatch) return;

    const groupMatch = findExactKeyPath(variables, 'group_id');
    const mutIdMatch = findExactKeyPath(variables, 'client_mutation_id');

    const formParams = {};
    for (const [k, v] of Object.entries(params)) {
      if (k === 'variables' || k === 'doc_id' || k === 'fb_api_req_friendly_name') continue;
      formParams[k] = v;
    }

    const template = {
      friendlyName,
      docId,
      variables,
      userIdPath: userIdMatch.path,
      isArray: Boolean(userIdMatch.isArray),
      groupId: groupMatch ? String(groupMatch.value || '') : '',
      clientMutationIdPath: mutIdMatch ? mutIdMatch.path : null,
      formParams,
      requestUrl: String(url),
      headers,
      capturedAt: now
    };

    emitEvent({ type: 'TEMPLATE_CAPTURED', template });
  }

  window.__FBGMM_GQL_HELPERS__ = {
    EVENT_NAME,
    findTargetUserIdPath,
    inspectOutgoingGraphql,
    MUTATION_NAME_RE
  };

  window.fetch = function patchedFetch(input, init) {
    try {
      const url = typeof input === 'string' ? input : (input && input.url ? input.url : '');
      const body = init && init.body !== undefined ? init.body : null;
      const headers = (init && init.headers) || (input && input.headers) || null;
      if (url && body) {
        inspectOutgoingGraphql(url, body, headers);
      }
    } catch {
      // Never break Facebook's own requests
    }
    return origFetch(input, init);
  };

  XMLHttpRequest.prototype.open = function patchedOpen(method, url, ...rest) {
    try {
      this.__fbgmmUrl = typeof url === 'string' ? url : String(url || '');
      this.__fbgmmHeaders = {};
    } catch {
      this.__fbgmmUrl = '';
      this.__fbgmmHeaders = {};
    }
    return origXhrOpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.setRequestHeader = function patchedSetRequestHeader(name, value) {
    try {
      if (!this.__fbgmmHeaders) this.__fbgmmHeaders = {};
      const lk = String(name || '').toLowerCase();
      if (CAPTURED_HEADER_KEYS.includes(lk) && value) {
        this.__fbgmmHeaders[lk] = String(value);
      }
    } catch {
      // Never break Facebook's own requests
    }
    return origXhrSetHeader.call(this, name, value);
  };

  XMLHttpRequest.prototype.send = function patchedSend(body) {
    try {
      if (this.__fbgmmUrl && body) {
        inspectOutgoingGraphql(this.__fbgmmUrl, body, this.__fbgmmHeaders);
      }
    } catch {
      // Never break Facebook's own requests
    }
    return origXhrSend.call(this, body);
  };
})();
