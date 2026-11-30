/*
  Groupie — a single, modernized admin toolbox for Google Groups for Workspace.

  Grabs every group on your domain and gives you one place to manage them:
  Duplicate a group with or without its members, Change a single Setting,
  Copy All Settings between groups, Empty a group of its members, and a Groups
  Directory to list/unlist groups from your domain's directory.

  API calls run against the Admin SDK and require Workspace admin privileges
  over groups. Add the Admin SDK API (AdminDirectory) and Groups Settings API
  (AdminGroupsSettings) as Advanced Services, then deploy as a Web app.

  Setup, deployment models, and updates: https://github.com/leoherzog/groupie
*/

function doGet() {
  const template = HtmlService.createTemplateFromFile('index.html');
  // Auto-detected from the account the calls run as (the deployer under
  // "execute as me", or the visitor under "execute as user"). Feeds the
  // UI heading, the new-group placeholder, and the client-side ID regex.
  template.domain = Session.getEffectiveUser().getEmail().split('@').pop();
  return template.evaluate()
    .setTitle('Groupie')
    .setFaviconUrl('https://favicon.show/groups.google.com/favicon.ico')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .addMetaTag('apple-mobile-web-app-capable', 'yes')
    .addMetaTag('mobile-web-app-capable', 'yes');
}

// https://developers.google.com/apps-script/advanced/admin-sdk-directory#list_all_groups
function getAllGroups() {
  let groups = [];
  let pageToken, page;
  do {
    page = AdminDirectory.Groups.list({
      "customer": "my_customer",
      "pageToken": pageToken
    });
    groups = groups.concat(page.groups || []);
    pageToken = page.nextPageToken;
  } while (pageToken);
  if (!groups.length) throw 'No groups found.';
  return groups;
}

function getGroupSettings(groupId) {
  return AdminGroupsSettings.Groups.get(groupId);
}

// Subsumes the unlister's showGroupInDirectory: call with
// ('includeInGlobalAddressList', 'true'|'false'). Read-modify-write of the
// full resource; returns the patched settings so the client can re-render
// without a re-fetch.
function setGroupSetting(groupId, settingToChange, newSetting) {
  const group = AdminGroupsSettings.Groups.get(groupId);
  group[settingToChange] = newSetting;
  return AdminGroupsSettings.Groups.patch(group, groupId);
}

function copySettings(groupIdToCopyFrom, groupIdToCopyTo, copyDescription) {
  const settingsToCopy = AdminGroupsSettings.Groups.get(groupIdToCopyFrom);
  const existingSettings = AdminGroupsSettings.Groups.get(groupIdToCopyTo);
  settingsToCopy.email = existingSettings.email;
  settingsToCopy.name = existingSettings.name;
  if (!copyDescription) settingsToCopy.description = existingSettings.description;
  return AdminGroupsSettings.Groups.update(settingsToCopy, groupIdToCopyTo);
}

function copyGroup(groupIdToCopyFrom, newGroupId, newGroupName, newGroupDescription) {
  AdminDirectory.Groups.insert({ "email": newGroupId, "name": newGroupName, "description": newGroupDescription });
  Utilities.sleep(1000); // Admin SDK is eventually consistent; let the new group settle.
  // copyDescription=false preserves the freshly inserted email/name/description
  // (the user's overrides) and clones every other setting.
  return copySettings(groupIdToCopyFrom, newGroupId, false);
}

// Direct members only; roles is a comma-separated filter, or undefined for everyone.
function directMembers_(groupId, roles) {
  let members = [];
  let pageToken, page;
  do {
    page = AdminDirectory.Members.list(groupId, {
      "roles": roles,
      "maxResults": 200,
      "pageToken": pageToken
    });
    members = members.concat(page.members || []);
    pageToken = page.nextPageToken;
  } while (pageToken);
  return members;
}

// Returns member ids, the one memberKey that works for every member type,
// including CUSTOMER entries that carry no email.
function listMemberIds(groupId, roles) {
  return directMembers_(groupId, roles.join(',')).map(m => m.id);
}

// Everything addMembers needs to recreate each membership with its role.
function listMembers(groupId) {
  return directMembers_(groupId).map(m => ({ email: m.email, id: m.id, role: m.role, type: m.type }));
}

const API_ROOT = 'https://admin.googleapis.com';
const MAX_RETRIES = 6;               // backoff waits 1, 2, 4 … 32 s, Google's recommended schedule
const TIME_BUDGET_MS = 4 * 60 * 1000; // headroom under the 6-minute execution limit
const RATE_REASONS = ['rateLimitExceeded', 'userRateLimitExceeded', 'quotaExceeded'];

/**
 * Adds members to a group with their original roles, retrying throttled and transient
 * failures with exponential backoff. The client sends small batches and paces them.
 * @param {string} groupKey
 * @param {Array<{email: string, id: string, role: string, type: string}>} members from listMembers()
 * @returns {{added: number, failed: Array<{member: string, reason: string}>}}
 */
function addMembers(groupKey, members) {
  const started = Date.now(), failed = [];
  let pending = members.map(member => ({ member })), added = 0, longestRound = 0;
  for (let attempt = 0; pending.length; attempt++) {
    if (attempt) {
      const wait = Math.round(1000 * 2 ** (attempt - 1) + Math.random() * 1000);
      if (attempt > MAX_RETRIES || Date.now() - started + wait + longestRound > TIME_BUDGET_MS) break;
      Utilities.sleep(wait);
    }
    const roundStarted = Date.now();
    const results = insertAll_(groupKey, pending.map(p => p.member));
    longestRound = Math.max(longestRound, Date.now() - roundStarted);
    pending = pending.filter((p, i) => {
      const { code, body } = results[i], error = body.error || {};
      if (code < 300 || code === 409) { added++; return false; } // 409: already a member
      p.reason = error.message || 'HTTP ' + code;
      if (isRetryable_(code, error)) return true;
      failed.push(p);
      return false;
    });
  }
  return {
    added,
    failed: failed.concat(pending).map(p => ({ member: p.member.email || p.member.id, reason: p.reason }))
  };
}

// Throttling, server errors, and the moment after creation when the new group can still 404.
function isRetryable_(code, error) {
  const reason = ((error.errors || [])[0] || {}).reason;
  return code === 429 || code >= 500
    || (code === 403 && RATE_REASONS.includes(reason))
    || (code === 404 && /groupKey/.test(error.message));
}

// Returns one {code, body} per member, in order. Tries a single batch request first and
// falls back to parallel single inserts when the batch endpoint rejects the request.
function insertAll_(groupKey, members) {
  const path = '/admin/directory/v1/groups/' + encodeURIComponent(groupKey) + '/members';
  // CUSTOMER members ("everyone in the organization") have no email, only the customer id.
  const bodies = members.map(m => JSON.stringify(m.email
    ? { email: m.email, role: m.role }
    : { id: m.id, type: m.type, role: m.role }));
  const headers = { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() };
  try {
    return sendBatch_(path, bodies, headers) || UrlFetchApp.fetchAll(bodies.map(payload => ({
      url: API_ROOT + path, method: 'post', contentType: 'application/json',
      headers, payload, muteHttpExceptions: true
    }))).map(r => ({ code: r.getResponseCode(), body: parseJson_(r.getContentText()) }));
  } catch (e) {
    // The daily UrlFetch quota won't recover within a retry window, so stop the copy.
    if (/too many times/i.test(e.message)) throw e;
    // Network failures throw instead of returning a status; retry them like a 503.
    return bodies.map(() => ({ code: 503, body: { error: { message: e.message } } }));
  }
}

// One multipart request to the Directory batch endpoint (up to 1,000 parts; each still
// counts against quota). A retryable rejection of the whole batch applies to every part;
// any other rejection returns null.
function sendBatch_(path, bodies, headers) {
  const boundary = 'groupie' + Utilities.getUuid();
  const payload = bodies.map((body, i) => [
    '--' + boundary, 'Content-Type: application/http', 'Content-ID: <member-' + i + '>', '',
    'POST ' + path, 'Content-Type: application/json; charset=UTF-8', '', body
  ].join('\r\n')).join('\r\n') + '\r\n--' + boundary + '--\r\n';
  const res = UrlFetchApp.fetch(API_ROOT + '/batch', {
    method: 'post', contentType: 'multipart/mixed; boundary=' + boundary,
    headers, payload, muteHttpExceptions: true
  });
  const code = res.getResponseCode(), body = parseJson_(res.getContentText());
  if (isRetryable_(code, body.error || {})) return bodies.map(() => ({ code, body }));
  const type = Object.entries(res.getHeaders()).find(([k]) => k.toLowerCase() === 'content-type');
  const reply = type && /boundary="?([^";]+)/.exec(type[1]);
  if (code !== 200 || !reply) return null;
  const results = bodies.map(() => ({ code: 503, body: {} })); // a part missing from the reply is retried
  res.getContentText().split('--' + reply[1]).forEach(part => {
    const id = /Content-ID:\s*<response-member-(\d+)>/i.exec(part);
    const status = /HTTP\/[\d.]+ (\d{3})/.exec(part);
    if (!id || !status) return;
    const json = part.indexOf('{', status.index);
    results[Number(id[1])] = { code: Number(status[1]), body: json < 0 ? {} : parseJson_(part.slice(json)) };
  });
  return results;
}

function parseJson_(text) {
  try { return JSON.parse(text); } catch (e) { return {}; }
}

// The client sends small batches so each call stays inside the 6-minute execution limit.
function removeMembers(groupId, memberIds) {
  memberIds.forEach(id => AdminDirectory.Members.remove(groupId, id));
}
