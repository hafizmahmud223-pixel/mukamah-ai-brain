// Strict request and response validation for isolated Piston-compatible code execution.
const LANGUAGE = /^[a-zA-Z0-9_+-]{1,40}$/;
const VERSION = /^[a-zA-Z0-9.*+_-]{1,40}$/;

export function normalizeCodeExecutionRequest(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid execution request");
  const { language, version, code } = value;
  if (typeof language !== "string" || !LANGUAGE.test(language)) throw new Error("Invalid language");
  if (typeof version !== "string" || !VERSION.test(version)) throw new Error("Invalid runtime version");
  if (typeof code !== "string" || !code.trim() || code.length > 30000) throw new Error("Invalid source code");
  const stdin = value.stdin === undefined ? "" : value.stdin;
  if (typeof stdin !== "string" || stdin.length > 5000) throw new Error("Invalid standard input");
  const args = value.args === undefined ? [] : value.args;
  if (!Array.isArray(args) || args.length > 20 ||
      args.some(arg => typeof arg !== "string" || arg.length > 100 || /[\u0000-\u001f\u007f]/.test(arg))) {
    throw new Error("Invalid execution arguments");
  }
  return { language, version, code, stdin, args: [...args] };
}

function boundedText(value, maxLength) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw new Error("Sandbox output must be text");
  return value.slice(0, maxLength);
}

function normalizeExitCode(value) {
  if (value === undefined || value === null) return null;
  if (!Number.isInteger(value) || value < -1 || value > 255) throw new Error("Invalid sandbox exit code");
  return value;
}

export function extractCodeExecutionResult(payload, request) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
      !payload.run || typeof payload.run !== "object" || Array.isArray(payload.run)) {
    throw new Error("Sandbox returned an invalid execution result");
  }
  const run = payload.run;
  const compile = payload.compile;
  if (compile !== undefined && compile !== null && (typeof compile !== "object" || Array.isArray(compile))) {
    throw new Error("Sandbox returned an invalid compile result");
  }
  return {
    language: typeof payload.language === "string" && LANGUAGE.test(payload.language) ? payload.language : request.language,
    version: typeof payload.version === "string" && VERSION.test(payload.version) ? payload.version : request.version,
    stdout: boundedText(run.stdout, 12000),
    stderr: boundedText(run.stderr, 12000),
    output: boundedText(run.output, 12000),
    exitCode: normalizeExitCode(run.code),
    signal: typeof run.signal === "string" ? boundedText(run.signal, 40) : null,
    compile: compile ? {
      stdout: boundedText(compile.stdout, 6000),
      stderr: boundedText(compile.stderr, 6000),
      exitCode: normalizeExitCode(compile.code)
    } : null
  };
}
