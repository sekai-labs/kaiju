"use strict";

/**
 * Generic k6 entry point. Reads a kaiju plan (pure data), builds scenarios,
 * executes HTTP steps and emits tagged metrics. No plan-specific code exists:
 * every plan of every shape is handled by this file.
 *
 * Env contract (set by the CLI / agent):
 *   KAIJU_PLAN            absolute path to plan JSON
 *   KAIJU_ENV             JSON: { baseUrl, variables, secrets }
 *   KAIJU_AUTH            JSON auth profile config (optional, decrypted)
 *   KAIJU_DATASETS        JSON: { datasetName: absoluteCsvPath }
 *   KAIJU_RUN_ID          run id used for metric tags
 *   KAIJU_PLAN_VERSION_ID plan version id used for metric tags
 */

const http = require("k6/http");
const { check, sleep } = require("k6");
const execution = require("k6/execution");
const { SharedArray } = require("k6/data");
const encoding = require("k6/encoding");
const { Trend, Rate, Counter } = require("k6/metrics");
const planLib = require("./plan.js");

const RUN_ID = __ENV.KAIJU_RUN_ID || "local";
const PLAN_VERSION_ID = __ENV.KAIJU_PLAN_VERSION_ID || "local";
const ENV = __ENV.KAIJU_ENV ? JSON.parse(__ENV.KAIJU_ENV) : {};
const AUTH_PROFILES_ENV = __ENV.KAIJU_AUTH_PROFILES ? JSON.parse(__ENV.KAIJU_AUTH_PROFILES) : null;
const AUTH_DEFAULT = __ENV.KAIJU_AUTH_DEFAULT || null;
const LEGACY_AUTH = __ENV.KAIJU_AUTH ? JSON.parse(__ENV.KAIJU_AUTH) : null;
const LEGACY_PROFILE_NAME = "__default";
const AUTH_PROFILES = {};
if (AUTH_PROFILES_ENV && typeof AUTH_PROFILES_ENV === "object") {
  Object.assign(AUTH_PROFILES, AUTH_PROFILES_ENV);
}
if (LEGACY_AUTH) AUTH_PROFILES[LEGACY_PROFILE_NAME] = LEGACY_AUTH;
const DEFAULT_AUTH_PROFILE = AUTH_DEFAULT && AUTH_PROFILES[AUTH_DEFAULT]
  ? AUTH_DEFAULT
  : LEGACY_AUTH
    ? LEGACY_PROFILE_NAME
    : null;
const textEncoder = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;

function payloadBytes(body) {
  if (body === null || body === undefined) return 0;
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return textEncoder ? textEncoder.encode(text).length : text.length;
}
const RAW_PLAN = JSON.parse(open(__ENV.KAIJU_PLAN));
const BUILT = planLib.buildOptions(RAW_PLAN);
const PLAN = BUILT.plan;
const options = BUILT.options;
options.tags = Object.assign({}, options.tags, {
  run_id: RUN_ID,
  plan_version_id: PLAN_VERSION_ID,
});

const metrics = {
  failed: new Rate("kaiju_failed"),
  timeout: new Rate("kaiju_timeout"),
  abortError: new Rate("kaiju_abort_error"),
  abortTimeout: new Rate("kaiju_abort_timeout"),
  responseSize: new Trend("kaiju_response_size"),
  requestSize: new Trend("kaiju_request_size"),
  errorSample: new Counter("kaiju_error_sample"),
  authLogin: new Rate("kaiju_auth_login_failed"),
  blockedRequest: new Counter("kaiju_blocked_request"),
};

const DATASETS = {};
if (__ENV.KAIJU_DATASETS) {
  const datasetPaths = JSON.parse(__ENV.KAIJU_DATASETS);
  const delimiters = {};
  (PLAN.datasets || []).forEach(function (def) {
    delimiters[def.name] = def.delimiter || ",";
  });
  Object.keys(datasetPaths).forEach(function (name) {
    DATASETS[name] = new SharedArray(name, function () {
      return parseCsv(open(datasetPaths[name]), delimiters[name] || ",");
    });
  });
}

/** Per-profile login state, keyed by profile name, so profiles never share a token. */
const authStates = {};
let authHydrated = false;
let iteration = 0;

function authStateFor(name) {
  if (!authStates[name]) {
    authStates[name] = { token: null, extractVars: {}, expiresAt: 0, loginIteration: 0, failed: false };
  }
  return authStates[name];
}

function hydrateAuthStates(data) {
  if (authHydrated || !data || !data.authStates) return;
  authHydrated = true;
  Object.keys(data.authStates).forEach(function (name) {
    authStates[name] = Object.assign(
      { token: null, extractVars: {}, expiresAt: 0, loginIteration: 0, failed: false },
      data.authStates[name],
    );
  });
}

function collectGroupAuthProfiles() {
  const seen = {};
  const names = [];
  (BUILT.groups || []).forEach(function (group) {
    (group.steps || []).forEach(function (step) {
      if (!step || !step.auth) return;
      const name = authProfileName(step);
      if (!name || seen[name] || !authConfigFor(name)) return;
      seen[name] = true;
      names.push(name);
    });
  });
  return names;
}

function hasUnboundTemplateVar(value, vars) {
  if (typeof value === "string") {
    const matches = value.match(/\{\{([^}]+)\}\}/g);
    if (!matches) return false;
    for (let i = 0; i < matches.length; i += 1) {
      const key = matches[i].slice(2, -2).trim();
      if (!Object.prototype.hasOwnProperty.call(vars, key)) return true;
    }
    return false;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      if (hasUnboundTemplateVar(value[i], vars)) return true;
    }
    return false;
  }
  if (value && typeof value === "object") {
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i += 1) {
      if (hasUnboundTemplateVar(value[keys[i]], vars)) return true;
    }
  }
  return false;
}

function isPerVuAuthProfile(config, vars) {
  if (!config || !config.login) return false;
  if (Object.keys(DATASETS).length === 0) return false;
  return hasUnboundTemplateVar(config.login, vars);
}

/** Resolve step > plan > environment default profile name. */
function authProfileName(step) {
  if (step && step.authProfile) return step.authProfile;
  if (PLAN.authProfile) return PLAN.authProfile;
  return DEFAULT_AUTH_PROFILE;
}

function authConfigFor(name) {
  return name && Object.prototype.hasOwnProperty.call(AUTH_PROFILES, name) ? AUTH_PROFILES[name] : null;
}

function parseCsv(text, delimiter) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (inQuotes) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"') {
      inQuotes = true;
    } else if (char === delimiter) {
      row.push(field);
      field = "";
    } else if (char === "\n") {
      row.push(field);
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
      field = "";
    } else if (char !== "\r") {
      field += char;
    }
  }
  row.push(field);
  if (row.length > 1 || row[0] !== "") rows.push(row);
  if (rows.length === 0) return [];
  const header = rows[0];
  const records = [];
  for (let r = 1; r < rows.length; r += 1) {
    const record = {};
    for (let c = 0; c < header.length; c += 1) {
      record[header[c]] = rows[r][c] === undefined ? "" : rows[r][c];
    }
    records.push(record);
  }
  return records;
}

function datasetRow(name) {
  const rows = name ? DATASETS[name] : null;
  if (!rows || rows.length === 0) return {};
  return rows[Math.floor(Math.random() * rows.length)];
}

function baseVars() {
  const vars = Object.assign({}, ENV.variables || {}, ENV.secrets || {}, PLAN.variables || {});
  vars.baseUrl = ENV.baseUrl || PLAN.baseUrl || vars.baseUrl || "";
  return vars;
}

function substituteDeep(value, vars) {
  if (typeof value === "string") return planLib.substitute(value, vars);
  if (Array.isArray(value)) return value.map(function (item) { return substituteDeep(item, vars); });
  if (value && typeof value === "object") {
    const result = {};
    Object.keys(value).forEach(function (key) {
      result[key] = substituteDeep(value[key], vars);
    });
    return result;
  }
  return value;
}

function headerValue(headers, name) {
  if (!headers) return undefined;
  const target = String(name).toLowerCase();
  const keys = Object.keys(headers);
  for (let i = 0; i < keys.length; i += 1) {
    if (keys[i].toLowerCase() === target) return headers[keys[i]];
  }
  return undefined;
}

function extractValue(response, extraction) {
  let raw;
  if (extraction.from === "header") {
    raw = headerValue(response.headers, extraction.header);
  } else if (extraction.from === "status") {
    raw = String(response.status);
  } else {
    const body = response.body;
    if (extraction.jsonPath) {
      try {
        const parsed = typeof body === "string" ? JSON.parse(body) : body;
        raw = planLib.getByPath(parsed, extraction.jsonPath);
      } catch (error) {
        raw = undefined;
      }
    } else if (extraction.regex) {
      const match = new RegExp(extraction.regex).exec(String(body || ""));
      raw = match ? (match[1] !== undefined ? match[1] : match[0]) : undefined;
    } else {
      raw = body;
    }
  }
  if (raw === undefined || raw === null || raw === "") {
    return extraction["default"] !== undefined ? extraction["default"] : undefined;
  }
  return typeof raw === "object" ? JSON.stringify(raw) : String(raw);
}

function tokenExpiry(vars) {
  const token = vars.token;
  if (!token || String(token).split(".").length !== 3) return 0;
  try {
    const payload = JSON.parse(encoding.b64decode(String(token).split(".")[1], "rawurl"));
    return typeof payload.exp === "number" ? payload.exp * 1000 : 0;
  } catch (error) {
    return 0;
  }
}

function login(name, config, state, vars) {
  const loginVars = Object.assign({}, vars, config.variables || {});
  const headers = {};
  const configuredHeaders = config.login.headers || {};
  Object.keys(configuredHeaders).forEach(function (key) {
    headers[key] = planLib.substitute(configuredHeaders[key], loginVars);
  });
  let body = null;
  if (config.login.body !== undefined && config.login.body !== null) {
    const resolved = substituteDeep(config.login.body, loginVars);
    if (config.login.bodyType === "form") {
      body = Object.keys(resolved)
        .map(function (key) {
          return encodeURIComponent(key) + "=" + encodeURIComponent(resolved[key]);
        })
        .join("&");
      if (!headerValue(headers, "content-type")) headers["Content-Type"] = "application/x-www-form-urlencoded";
    } else if (config.login.bodyType === "text") {
      body = String(resolved);
    } else {
      body = JSON.stringify(resolved);
      if (!headerValue(headers, "content-type")) headers["Content-Type"] = "application/json";
    }
  }
  const url = planLib.buildUrl(
    planLib.substitute(config.login.path, loginVars),
    loginVars,
    null,
  );
  const response = http.request(config.login.method, url, body, {
    headers: headers,
    timeout: PLAN.requestTimeout,
    tags: {
      step_id: "__auth",
      auth_profile: name,
      kaiju_group: "__auth",
      group: "__auth",
      phase: "test",
      endpoint: "AUTH " + config.login.path,
    },
  });
  let failed = !!(response.error) || response.status < 200 || response.status >= 300;
  const extracted = {};
  (config.extract || []).forEach(function (extraction) {
    const value = extractValue(response, extraction);
    if (value === undefined) {
      failed = true;
      return;
    }
    extracted[extraction.var] = value;
  });
  metrics.authLogin.add(failed ? 1 : 0, { step_id: "__auth", phase: "test", auth_profile: name });
  if (failed) {
    const errorText = String(response.error || "");
    const timedOut = response.error_code === 1050 || /timeout/i.test(errorText);
    const status = response.status || 0;
    metrics.errorSample.add(1, {
      step_id: "__auth",
      group: "__auth",
      phase: "test",
      status: String(status),
      error_category: errorCategory(status, response.error_code, timedOut, false),
      error_code: String(response.error_code || ""),
      method: config.login.method,
      endpoint: "AUTH " + config.login.path,
      snippet: String(response.body || errorText).replace(/\s+/g, " ").slice(0, 2000),
    });
    state.token = null;
    state.failed = true;
    return false;
  }
  state.failed = false;
  Object.assign(state.extractVars, extracted);
  const firstVar = (config.extract && config.extract[0] && config.extract[0].var) || "token";
  state.token = extracted[firstVar] !== undefined ? extracted[firstVar] : null;
  state.expiresAt = tokenExpiry({ token: state.token });
  state.loginIteration = iteration;
  Object.assign(vars, extracted);
  return state.token !== null;
}

function ensureAuth(vars, step) {
  if (!step.auth) return true;
  const name = authProfileName(step);
  const config = authConfigFor(name);
  if (!config) return true;
  const state = authStateFor(name);
  if (state.failed) return false;
  const refreshEvery = config.refreshEveryIterations || 0;
  const skewMs = (config.refreshSkewSeconds || 0) * 1000;
  const expired = state.expiresAt > 0 && Date.now() + skewMs >= state.expiresAt;
  const iterationRefresh = refreshEvery > 0 && iteration - state.loginIteration >= refreshEvery;
  if (!state.token || expired || iterationRefresh) {
    if (!login(name, config, state, vars)) return false;
  }
  Object.assign(vars, state.extractVars);
  return state.token !== null;
}

function applyAuth(url, vars, step) {
  if (!step.auth) return { url: url, headers: {} };
  const name = authProfileName(step);
  const config = authConfigFor(name);
  const state = name ? authStates[name] : null;
  if (!config || !state || !state.token) return { url: url, headers: {} };
  const apply = config.apply || {};
  const type = apply.type || "bearer";
  if (type === "query") {
    const param = apply.queryParam || "access_token";
    return {
      url: url + (url.indexOf("?") === -1 ? "?" : "&") + encodeURIComponent(param) + "=" + encodeURIComponent(state.token),
      headers: {},
    };
  }
  const header = apply.header || "Authorization";
  const prefix = type === "bearer" ? (apply.prefix === undefined ? "Bearer " : apply.prefix) : "";
  return { url: url, headers: { [header]: prefix + state.token } };
}

function buildBody(step, vars) {
  if (step.body === undefined || step.body === null || step.bodyType === "none") return null;
  const resolved = substituteDeep(step.body, vars);
  const type = step.bodyType || "json";
  if (type === "json") return JSON.stringify(resolved);
  if (type === "form") {
    return Object.keys(resolved)
      .map(function (key) {
        return encodeURIComponent(key) + "=" + encodeURIComponent(resolved[key]);
      })
      .join("&");
  }
  return typeof resolved === "object" ? JSON.stringify(resolved) : String(resolved);
}

function contentTypeFor(step) {
  const type = step.bodyType || (step.body !== undefined ? "json" : "none");
  if (type === "json") return "application/json";
  if (type === "form") return "application/x-www-form-urlencoded";
  if (type === "text") return "text/plain";
  return null;
}

function errorCategory(status, errorCode, timedOut, authFailed) {
  if (authFailed) return "auth";
  if (timedOut) return "timeout";
  if (status === 0) return errorCode ? "transport" : "no-response";
  if (status >= 500) return "5xx";
  if (status >= 400) return "4xx";
  if (status >= 300) return "3xx";
  return "other";
}

function expectedStatus(step, response) {
  if (step.expect && step.expect.status && step.expect.status.length > 0) {
    return step.expect.status.indexOf(response.status) !== -1;
  }
  return response.status >= 200 && response.status < 400;
}

function mergeSubstitutedHeaders(target, source, vars) {
  if (!source) return;
  Object.keys(source).forEach(function (key) {
    target[key] = planLib.substitute(source[key], vars);
  });
}

function buildStepRequest(step, group, phase, vars) {
  const authOk = ensureAuth(vars, step);
  const authProfile = step.auth ? authProfileName(step) : null;
  const headers = {};
  mergeSubstitutedHeaders(headers, PLAN.defaults.headers, vars);
  mergeSubstitutedHeaders(headers, step.headers, vars);
  const contentType = contentTypeFor(step);
  if (contentType && !headerValue(headers, "content-type")) headers["Content-Type"] = contentType;

  const query = step.query ? substituteDeep(step.query, vars) : null;
  let url = planLib.buildUrl(planLib.substitute(step.path, vars), vars, query);
  const auth = applyAuth(url, vars, step);
  url = auth.url;
  Object.keys(auth.headers).forEach(function (key) {
    headers[key] = auth.headers[key];
  });

  const tags = Object.assign({}, step.tags || {}, {
    step_id: step.id,
    step_name: step.name || step.id,
    group: group.id,
    kaiju_group: group.id,
    endpoint: step.method + " " + step.path,
    phase: phase,
    run_id: RUN_ID,
    plan_version_id: PLAN_VERSION_ID,
  });
  if (authProfile) tags.auth_profile = authProfile;

  const params = {
    headers: headers,
    tags: tags,
    timeout: PLAN.requestTimeout || "60s",
  };
  return {
    step: step,
    group: group,
    phase: phase,
    vars: vars,
    method: step.method,
    url: url,
    body: buildBody(step, vars),
    params: params,
    authFailed: !authOk,
  };
}

function processStepResponse(request, response) {
  const step = request.step;
  const group = request.group;
  const phase = request.phase;
  const tags = request.params.tags;

  const statusOk = expectedStatus(step, response);
  const errorText = String(response.error || "");
  const timedOut = response.error_code === 1050 || /timeout/i.test(errorText);
  const authFailed = request.authFailed === true;
  let failed = authFailed || !statusOk || response.status === 0 || /^(dial|connection|EOF)/i.test(errorText);
  if (step.expect && step.expect.maxDuration) {
    if (response.timings && response.timings.duration > planLib.durationToMs(step.expect.maxDuration)) failed = true;
  }
  if (step.expect && step.expect.bodyContains) {
    if (String(response.body || "").indexOf(step.expect.bodyContains) === -1) failed = true;
  }

  metrics.failed.add(failed ? 1 : 0, tags);
  metrics.timeout.add(timedOut ? 1 : 0, tags);
  if (authFailed) metrics.blockedRequest.add(1, tags);
  // Dedicated global series for auto-abort thresholds: sharing a threshold key
  // with SLOs would make SLO failures abort the run.
  const minAbortRequests =
    PLAN && PLAN.abort && typeof PLAN.abort.minRequests === "number" ? PLAN.abort.minRequests : 0;
  const completedCount =
    execution && execution.instance && typeof execution.instance.iterationsCompleted === "number"
      ? execution.instance.iterationsCompleted + 1
      : execution && execution.scenario && typeof execution.scenario.iterationInTest === "number"
        ? execution.scenario.iterationInTest + 1
        : minAbortRequests;
  if (completedCount >= minAbortRequests) {
    metrics.abortError.add(failed ? 1 : 0, { phase: phase });
    metrics.abortTimeout.add(timedOut ? 1 : 0, { phase: phase });
  }
  metrics.responseSize.add(payloadBytes(response.body), tags);
  metrics.requestSize.add(payloadBytes(request.body), tags);
  check(response, { [step.id + " ok"]: function () { return !failed; } }, tags);

  if (failed) {
    metrics.errorSample.add(1, {
      step_id: step.id,
      group: group.id,
      phase: phase,
      status: String(response.status),
      error_category: errorCategory(response.status, response.error_code, timedOut, authFailed),
      error_code: String(response.error_code || ""),
      method: step.method,
      endpoint: step.method + " " + step.path,
      snippet: String(response.body || "").replace(/\s+/g, " ").slice(0, 2000),
    });
  }

  (step.extract || []).forEach(function (extraction) {
    const value = extractValue(response, extraction);
    if (value !== undefined) request.vars[extraction.var] = value;
  });

  return response;
}

function doStep(step, group, phase, vars) {
  const request = buildStepRequest(step, group, phase, vars);
  if (request.authFailed) {
    return processStepResponse(request, {
      status: 0,
      headers: {},
      body: "",
      timings: { duration: 0 },
      error: "authentication failed",
      error_code: 0,
    });
  }
  const response = http.request(request.method, request.url, request.body, request.params);
  return processStepResponse(request, response);
}

function thinkTimeMs(step, group) {
  const raw = step.thinkTime || group.thinkTime;
  return raw ? planLib.durationToMs(raw) : 0;
}

function stepVarsFor(step, group, vars) {
  const stepVars = Object.assign({}, vars);
  if (step.dataset && step.dataset !== group.dataset) Object.assign(stepVars, datasetRow(step.dataset));
  return stepVars;
}

function executeOne(step, group, phase, vars) {
  if (!step) return;
  const stepVars = stepVarsFor(step, group, vars);
  doStep(step, group, phase, stepVars);
  // Extracted variables chain into later steps of the same iteration.
  Object.assign(vars, stepVars);
  const pause = thinkTimeMs(step, group);
  if (pause > 0) sleep(pause / 1000);
}

function executeSequential(steps, group, phase, vars) {
  for (let i = 0; i < steps.length; i += 1) {
    executeOne(steps[i], group, phase, vars);
  }
}

/** Run every step concurrently; extracted variables do not chain. */
function executeParallel(group, phase, vars) {
  const requests = [];
  const contexts = [];
  group.steps.forEach(function (step) {
    const stepVars = stepVarsFor(step, group, vars);
    const request = buildStepRequest(step, group, phase, stepVars);
    if (request.authFailed) {
      processStepResponse(request, {
        status: 0,
        headers: {},
        body: "",
        timings: { duration: 0 },
        error: "authentication failed",
        error_code: 0,
      });
      return;
    }
    contexts.push(request);
    requests.push({
      method: request.method,
      url: request.url,
      body: request.body,
      params: request.params,
    });
  });
  if (requests.length === 0) return;
  const responses = http.batch(requests);
  responses.forEach(function (response, index) {
    processStepResponse(contexts[index], response);
  });
  const pause = group.thinkTime ? planLib.durationToMs(group.thinkTime) : 0;
  if (pause > 0) sleep(pause / 1000);
}

function scenarioIteration() {
  try {
    const value = execution.scenario && execution.scenario.iterationInTest;
    if (typeof value === "number" && isFinite(value)) return value;
  } catch (error) {
    // fall through to the local counter
  }
  return iteration > 0 ? iteration - 1 : 0;
}

function executeGroup(group, phase, data) {
  const vars = Object.assign(baseVars(), data && data.vars ? data.vars : {});
  Object.assign(vars, datasetRow(group.dataset));
  const selection = group.selection || "sequential";
  if (selection === "parallel") {
    executeParallel(group, phase, vars);
    return;
  }
  if (selection === "shuffle") {
    executeSequential(planLib.shuffleSteps(group.steps), group, phase, vars);
    return;
  }
  if (selection === "random" || selection === "weighted" || selection === "round-robin") {
    const index = planLib.pickSingleStepIndex(group.steps, selection, scenarioIteration(), Math.random);
    executeOne(group.steps[index], group, phase, vars);
    return;
  }
  executeSequential(group.steps, group, phase, vars);
}

function runGroup(index, data) {
  hydrateAuthStates(data);
  iteration += 1;
  const group = BUILT.groups[index];
  if (!group) return;
  executeGroup(group, "test", data);
}

function runWarmup(data) {
  hydrateAuthStates(data);
  iteration += 1;
  const group = BUILT.groups.filter(function (candidate) { return candidate.warmup; })[0];
  if (!group) return;
  executeGroup(group, "warmup", data);
}

function currentScenarioName() {
  try {
    return execution.scenario && execution.scenario.name;
  } catch (error) {
    return undefined;
  }
}

/** One iteration for a per-endpoint-rate scenario: execute its mapped step. */
function runEndpointStep(data) {
  hydrateAuthStates(data);
  iteration += 1;
  const scenarioName = currentScenarioName();
  const entry = scenarioName ? BUILT.endpointScenarios[scenarioName] : null;
  if (!entry) return;
  const group = BUILT.groups[entry.groupIndex];
  if (!group) return;
  let step = null;
  for (let i = 0; i < group.steps.length; i += 1) {
    if (group.steps[i].id === entry.stepId) {
      step = group.steps[i];
      break;
    }
  }
  if (!step) return;
  const vars = Object.assign(baseVars(), data && data.vars ? data.vars : {});
  Object.assign(vars, datasetRow(group.dataset));
  if (step.dataset && step.dataset !== group.dataset) Object.assign(vars, datasetRow(step.dataset));
  doStep(step, group, "test", vars);
}

function standaloneGroup(id, name) {
  return { id: id, name: name, thinkTime: "0s", dataset: null, selection: "sequential", steps: [] };
}

exports.setup = function () {
  iteration += 1;
  const vars = baseVars();
  collectGroupAuthProfiles().forEach(function (name) {
    const config = authConfigFor(name);
    if (!config || isPerVuAuthProfile(config, vars)) return;
    const state = authStateFor(name);
    login(name, config, state, Object.assign({}, vars));
  });
  executeSequential(BUILT.setupSteps || [], standaloneGroup("setup", "Setup"), "warmup", vars);
  return { vars: vars, authStates: authStates };
};

exports.teardown = function (data) {
  hydrateAuthStates(data);
  iteration += 1;
  const vars = Object.assign(baseVars(), data && data.vars ? data.vars : {});
  executeSequential(BUILT.teardownSteps || [], standaloneGroup("teardown", "Teardown"), "warmup", vars);
  return { vars: vars };
};

exports.execWarmup = function (data) { runWarmup(data); };
exports.execStep = function (data) { runEndpointStep(data); };
exports.exec0 = function (data) { runGroup(0, data); };
exports.exec1 = function (data) { runGroup(1, data); };
exports.exec2 = function (data) { runGroup(2, data); };
exports.exec3 = function (data) { runGroup(3, data); };
exports.exec4 = function (data) { runGroup(4, data); };
exports.exec5 = function (data) { runGroup(5, data); };
exports.exec6 = function (data) { runGroup(6, data); };
exports.exec7 = function (data) { runGroup(7, data); };
exports.exec8 = function (data) { runGroup(8, data); };
exports.exec9 = function (data) { runGroup(9, data); };
exports.exec10 = function (data) { runGroup(10, data); };
exports.exec11 = function (data) { runGroup(11, data); };
exports.exec12 = function (data) { runGroup(12, data); };
exports.exec13 = function (data) { runGroup(13, data); };
exports.exec14 = function (data) { runGroup(14, data); };
exports.exec15 = function (data) { runGroup(15, data); };
exports.exec16 = function (data) { runGroup(16, data); };
exports.exec17 = function (data) { runGroup(17, data); };
exports.exec18 = function (data) { runGroup(18, data); };
exports.exec19 = function (data) { runGroup(19, data); };
exports.exec20 = function (data) { runGroup(20, data); };
exports.exec21 = function (data) { runGroup(21, data); };
exports.exec22 = function (data) { runGroup(22, data); };
exports.exec23 = function (data) { runGroup(23, data); };
exports.exec24 = function (data) { runGroup(24, data); };
exports.exec25 = function (data) { runGroup(25, data); };
exports.exec26 = function (data) { runGroup(26, data); };
exports.exec27 = function (data) { runGroup(27, data); };
exports.exec28 = function (data) { runGroup(28, data); };
exports.exec29 = function (data) { runGroup(29, data); };
exports.exec30 = function (data) { runGroup(30, data); };
exports.exec31 = function (data) { runGroup(31, data); };

exports.options = options;
