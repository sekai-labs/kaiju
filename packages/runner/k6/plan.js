"use strict";

/**
 * Plan -> k6 options compiler.
 *
 * This file runs both inside k6 (goja) and inside Node (CLI, API, agent), so it
 * must stay dependency-free CommonJS. Plans are data; all scenario construction
 * happens here and in runner.js.
 */

var DURATION_RE = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/;
var UNIT_MS = { ms: 1, s: 1000, m: 60000, h: 3600000 };

function durationToMs(value) {
  if (typeof value === "number") return value;
  if (!value) return 0;
  var match = DURATION_RE.exec(String(value));
  if (!match) throw new Error("Invalid duration: " + value);
  return Number(match[1]) * UNIT_MS[match[2]];
}

function msToDuration(ms) {
  if (ms % 3600000 === 0) return ms / 3600000 + "h";
  if (ms % 60000 === 0) return ms / 60000 + "m";
  if (ms % 1000 === 0) return ms / 1000 + "s";
  return ms + "ms";
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function normalizePlan(raw) {
  var plan = clone(raw || {});
  plan.schemaVersion = plan.schemaVersion || 1;
  plan.name = plan.name || "Untitled plan";
  plan.timeout = plan.timeout || "10m";
  plan.requestTimeout = plan.requestTimeout || "60s";
  plan.warmup = plan.warmup || "0s";
  plan.variables = plan.variables || {};
  plan.blocks = plan.blocks || [];
  plan.datasets = plan.datasets || [];
  plan.slos = plan.slos || [];
  plan.defaults = plan.defaults || {};
  plan.defaults.headers = plan.defaults.headers || {};
  plan.defaults.tags = plan.defaults.tags || {};
  plan.defaults.thinkTime = plan.defaults.thinkTime || "0s";
  plan.groups = (plan.groups || []).map(function (group) {
    var copy = clone(group);
    copy.selection = copy.selection || "sequential";
    copy.thinkTime = copy.thinkTime || plan.defaults.thinkTime;
    copy.matrix = copy.matrix === true;
    copy.steps = copy.steps || [];
    if (copy.executor === "ramping-vus") copy.startVUs = copy.startVUs || 0;
    if (copy.executor === "ramping-arrival-rate") copy.startRate = copy.startRate || 0;
    if (copy.executor === "constant-arrival-rate" || copy.executor === "ramping-arrival-rate") {
      copy.timeUnit = copy.timeUnit || "1s";
    }
    return copy;
  });
  return plan;
}

function resolveSteps(plan, group) {
  var blocks = {};
  (plan.blocks || []).forEach(function (block) {
    blocks[block.id] = block;
  });
  var resolved = [];
  (group.steps || []).forEach(function (ref) {
    if (ref && ref.block) {
      var block = blocks[ref.block];
      if (!block) throw new Error('Group "' + group.id + '" references unknown block "' + ref.block + '"');
      block.steps.forEach(function (step) {
        var copy = clone(step);
        copy.dataset = copy.dataset || group.dataset;
        resolved.push(copy);
      });
      return;
    }
    var stepCopy = clone(ref);
    stepCopy.dataset = stepCopy.dataset || group.dataset;
    resolved.push(stepCopy);
  });
  if (resolved.length === 0) throw new Error('Group "' + group.id + '" has no steps');
  return resolved;
}

function groupHasMatrix(plan) {
  return (plan.groups || []).some(function (group) {
    return group.matrix === true;
  });
}

function scaleStages(stages, targetMax, startValue) {
  var currentMax = Math.max.apply(
    null,
    (stages || []).map(function (stage) {
      return stage.target;
    }).concat([startValue || 0]),
  );
  if (!currentMax || currentMax <= 0) return stages;
  var factor = targetMax / currentMax;
  return (stages || []).map(function (stage) {
    return {
      target: Math.max(0, Math.round(stage.target * factor)),
      duration: stage.duration,
    };
  });
}

function scaleStageDurations(stages, totalMs) {
  var current = (stages || []).reduce(function (sum, stage) {
    return sum + durationToMs(stage.duration);
  }, 0);
  if (!current) return stages;
  var factor = totalMs / current;
  return (stages || []).map(function (stage) {
    return {
      target: stage.target,
      duration: msToDuration(Math.max(1000, Math.round(durationToMs(stage.duration) * factor))),
    };
  });
}

/**
 * Apply campaign/matrix overrides. Groups with matrix=true are targeted; if no
 * group is marked, every group is.
 */
function applyOverrides(plan, overrides) {
  if (!overrides) return plan;
  var copy = clone(plan);
  var anyMatrix = groupHasMatrix(copy);
  copy.groups.forEach(function (group) {
    var targeted = overrides.groupId ? group.id === overrides.groupId : anyMatrix ? group.matrix === true : true;
    if (!targeted) return;
    var executor = group.executor;
    if (overrides.vus) {
      if (executor === "constant-vus" || executor === "per-vu-iterations" || executor === "shared-iterations") {
        group.vus = overrides.vus;
      } else if (executor === "ramping-vus") {
        group.startVUs = Math.min(group.startVUs || 0, overrides.vus);
        group.stages = scaleStages(group.stages, overrides.vus, group.startVUs);
      } else if (executor === "constant-arrival-rate" || executor === "ramping-arrival-rate") {
        group.maxVUs = Math.max(overrides.vus, group.preAllocatedVUs || 1);
        group.preAllocatedVUs = Math.min(group.preAllocatedVUs || 1, group.maxVUs);
      }
    }
    if (overrides.rps) {
      if (executor === "constant-arrival-rate") {
        group.rate = overrides.rps;
      } else if (executor === "ramping-arrival-rate") {
        group.stages = scaleStages(group.stages, overrides.rps, group.startRate || 0);
      }
    }
    if (overrides.duration) {
      var overrideMs = durationToMs(overrides.duration);
      if (executor === "constant-vus" || executor === "constant-arrival-rate") {
        group.duration = overrides.duration;
      } else if (executor === "ramping-vus" || executor === "ramping-arrival-rate") {
        group.stages = scaleStageDurations(group.stages, overrideMs);
      } else {
        group.maxDuration = overrides.duration;
      }
    }
  });
  if (overrides.baseUrl) copy.baseUrl = overrides.baseUrl;
  if (overrides.timeout) copy.timeout = overrides.timeout;
  if (overrides.warmup) copy.warmup = overrides.warmup;
  return copy;
}

function scenarioForGroup(group, index, plan, warmupMs) {
  var config = {
    exec: "exec" + index,
    tags: Object.assign({}, plan.defaults.tags || {}, group.tags || {}, {
      group: group.id,
      kaiju_group: group.id,
      phase: "test",
    }),
  };
  if (warmupMs > 0) config.startTime = msToDuration(warmupMs);
  if (group.gracefulStop) config.gracefulStop = group.gracefulStop;
  switch (group.executor) {
    case "constant-vus":
      config.executor = "constant-vus";
      config.vus = group.vus;
      config.duration = group.duration;
      break;
    case "ramping-vus":
      config.executor = "ramping-vus";
      config.startVUs = group.startVUs || 0;
      config.stages = group.stages;
      if (group.gracefulRampDown) config.gracefulRampDown = group.gracefulRampDown;
      break;
    case "constant-arrival-rate":
      config.executor = "constant-arrival-rate";
      config.rate = group.rate;
      config.timeUnit = group.timeUnit || "1s";
      config.duration = group.duration;
      config.preAllocatedVUs = group.preAllocatedVUs;
      config.maxVUs = group.maxVUs;
      break;
    case "ramping-arrival-rate":
      config.executor = "ramping-arrival-rate";
      config.startRate = group.startRate || 0;
      config.timeUnit = group.timeUnit || "1s";
      config.stages = group.stages;
      config.preAllocatedVUs = group.preAllocatedVUs;
      config.maxVUs = group.maxVUs;
      break;
    case "per-vu-iterations":
      config.executor = "per-vu-iterations";
      config.vus = group.vus;
      config.iterations = group.iterations;
      if (group.maxDuration) config.maxDuration = group.maxDuration;
      break;
    case "shared-iterations":
      config.executor = "shared-iterations";
      config.vus = group.vus;
      config.iterations = group.iterations;
      if (group.maxDuration) config.maxDuration = group.maxDuration;
      break;
    default:
      throw new Error("Unsupported executor: " + group.executor);
  }
  return config;
}

function sloTagSelector(slo) {
  var tags = ["phase:test"];
  if (slo.group) tags.push("group:" + slo.group);
  if (slo.step) tags.push("step_id:" + slo.step);
  return tags.join(",");
}

function sloExpression(slo) {
  switch (slo.metric) {
    case "p50":
      return "p(50)" + slo.op + slo.value;
    case "p90":
      return "p(90)" + slo.op + slo.value;
    case "p95":
      return "p(95)" + slo.op + slo.value;
    case "p99":
      return "p(99)" + slo.op + slo.value;
    case "avg":
      return "avg" + slo.op + slo.value;
    case "errorRate":
      return "rate" + slo.op + slo.value;
    case "timeoutRate":
      return "rate" + slo.op + slo.value;
    case "rps":
      return "rate" + slo.op + slo.value;
    case "droppedIterations":
      return "count" + slo.op + slo.value;
    default:
      throw new Error("Unsupported SLO metric: " + slo.metric);
  }
}

function metricForSlo(slo) {
  var selector = "{" + sloTagSelector(slo) + "}";
  switch (slo.metric) {
    case "errorRate":
      return "kaiju_failed" + selector;
    case "timeoutRate":
      return "kaiju_timeout" + selector;
    case "rps":
      return "http_reqs" + selector;
    case "droppedIterations":
      return "dropped_iterations" + selector;
    default:
      return "http_req_duration" + selector;
  }
}

/** Compile SLOs (and auto-abort limits) into k6 thresholds. */
function buildThresholds(plan) {
  var expressions = {};
  function add(key, expression) {
    if (!expressions[key]) expressions[key] = [];
    if (expressions[key].indexOf(expression) === -1) expressions[key].push(expression);
  }
  (plan.slos || []).forEach(function (slo) {
    add(metricForSlo(slo), sloExpression(slo));
  });
  var abort = plan.abort;
  var abortKeys = [];
  if (abort) {
    if (typeof abort.errorRate === "number") {
      var errorKey = "kaiju_abort_error{phase:test}";
      add(errorKey, "rate<" + abort.errorRate);
      abortKeys.push(errorKey);
    }
    if (typeof abort.timeoutRate === "number") {
      var timeoutKey = "kaiju_abort_timeout{phase:test}";
      add(timeoutKey, "rate<" + abort.timeoutRate);
      abortKeys.push(timeoutKey);
    }
  }
  var thresholds = {};
  Object.keys(expressions).forEach(function (key) {
    var aborting = abortKeys.indexOf(key) !== -1;
    // k6 v2 expects an array of threshold configs, never a bare string/object.
    thresholds[key] = expressions[key].map(function (expression) {
      if (aborting) {
        return {
          threshold: expression,
          abortOnFail: true,
          delayAbortEval: (abort && abort.window) || "10s",
        };
      }
      return { threshold: expression };
    });
  });
  return thresholds;
}

/**
 * Build k6 options plus a manifest describing each scenario's steps. The
 * manifest is consumed by runner.js and by Node-side tooling for display.
 */
function buildOptions(rawPlan) {
  var plan = normalizePlan(rawPlan);
  var warmupMs = durationToMs(plan.warmup);
  var scenarios = {};
  var groups = [];
  var requestTimeoutMs = durationToMs(plan.requestTimeout || "60s");

  plan.groups.forEach(function (group, index) {
    var steps = resolveSteps(plan, group);
    var scenarioName = "g" + index + "_" + String(group.id).replace(/[^A-Za-z0-9_-]/g, "_");
    scenarios[scenarioName] = scenarioForGroup(group, index, plan, warmupMs);
    groups.push({
      index: index,
      id: group.id,
      name: group.name,
      executor: group.executor,
      scenario: scenarioName,
      selection: group.selection,
      thinkTime: group.thinkTime || plan.defaults.thinkTime || "0s",
      dataset: group.dataset || null,
      matrix: group.matrix === true,
      steps: steps,
    });
  });

  if (warmupMs > 0) {
    var warmupSteps = resolveSteps(plan, plan.groups[0]);
    scenarios.warmup = {
      executor: "constant-vus",
      vus: 1,
      duration: plan.warmup,
      exec: "execWarmup",
      gracefulStop: "5s",
      tags: { phase: "warmup", group: "warmup", kaiju_group: "warmup" },
    };
    groups.push({
      index: -1,
      id: "warmup",
      name: "Warm-up",
      executor: "constant-vus",
      scenario: "warmup",
      selection: "sequential",
      thinkTime: "0s",
      dataset: plan.groups[0].dataset || null,
      matrix: false,
      steps: warmupSteps,
      warmup: true,
    });
  }

  var options = {
    scenarios: scenarios,
    thresholds: buildThresholds(plan),
    discardResponseBodies: false,
    summaryTrendStats: ["avg", "min", "med", "p(90)", "p(95)", "p(99)", "max"],
    // k6 clamps request durations at the per-request timeout.
    setupTimeout: "30s",
    teardownTimeout: "30s",
  };

  return {
    options: options,
    plan: plan,
    groups: groups,
    warmupMs: warmupMs,
    requestTimeoutMs: requestTimeoutMs,
    runTimeoutMs: durationToMs(plan.timeout || "10m"),
  };
}

/** Join a step path with the environment base URL and append query params. */
function buildUrl(path, vars, query) {
  var url = String(path == null ? "" : path);
  if (!/^https?:\/\//i.test(url)) {
    var base = vars && vars.baseUrl ? String(vars.baseUrl) : "";
    url = base.replace(/\/+$/, "") + "/" + url.replace(/^\/+/, "");
  }
  var pairs = [];
  if (query) {
    Object.keys(query).forEach(function (key) {
      var value = query[key];
      if (value === undefined || value === null) return;
      pairs.push(encodeURIComponent(key) + "=" + encodeURIComponent(String(value)));
    });
  }
  if (pairs.length > 0) {
    url += (url.indexOf("?") === -1 ? "?" : "&") + pairs.join("&");
  }
  return url;
}

/** Replace {{var}} placeholders. Unknown variables become an empty string. */
function substitute(value, vars) {
  return String(value).replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, function (_, name) {
    var replacement = vars && Object.prototype.hasOwnProperty.call(vars, name) ? vars[name] : "";
    return replacement == null ? "" : String(replacement);
  });
}

/** Minimal JSONPath: $.a.b[0].c, $['a'], $[0]. */
function getByPath(object, path) {
  if (!path) return undefined;
  var trimmed = String(path).replace(/^\$/, "");
  if (!trimmed) return object;
  var segments = [];
  var regex = /\.([A-Za-z0-9_$-]+)|\[(\d+)\]|\['([^']*)'\]|\["([^"]*)"\]/g;
  var match;
  while ((match = regex.exec(trimmed))) {
    if (match[1] !== undefined) segments.push(match[1]);
    else if (match[2] !== undefined) segments.push(Number(match[2]));
    else segments.push(match[3] !== undefined ? match[3] : match[4]);
  }
  if (segments.length === 0 && trimmed && trimmed.charAt(0) !== "." && trimmed.charAt(0) !== "[") {
    return object;
  }
  var current = object;
  for (var i = 0; i < segments.length; i += 1) {
    if (current === null || current === undefined) return undefined;
    current = current[segments[i]];
  }
  return current;
}

module.exports = {
  durationToMs: durationToMs,
  msToDuration: msToDuration,
  normalizePlan: normalizePlan,
  resolveSteps: resolveSteps,
  applyOverrides: applyOverrides,
  buildOptions: buildOptions,
  buildThresholds: buildThresholds,
  buildUrl: buildUrl,
  substitute: substitute,
  getByPath: getByPath,
  sloExpression: sloExpression,
  metricForSlo: metricForSlo,
};
