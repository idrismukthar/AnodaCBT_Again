const baseUrl = process.env.LAN_TEST_URL || "http://127.0.0.1:3000/";
const virtualUsers = Number(process.env.LAN_TEST_USERS || 20);
const scenario = process.env.LAN_TEST_SCENARIO || "http";
const target = new URL(baseUrl);
const samplesByPath = new Map();
let failedUsers = 0;
const startedAt = Date.now();

if (!Number.isSafeInteger(virtualUsers) || virtualUsers < 1 || virtualUsers > 1000) {
  throw new Error("LAN_TEST_USERS must be an integer between 1 and 1000.");
}
if (!["http", "student-login"].includes(scenario)) {
  throw new Error("LAN_TEST_SCENARIO must be http or student-login.");
}
if (scenario === "student-login" &&
    (!process.env.LAN_TEST_ADMISSION_NO ||
      !process.env.LAN_TEST_SURNAME ||
      !process.env.LAN_TEST_CLASS)) {
  throw new Error(
    "Set LAN_TEST_ADMISSION_NO, LAN_TEST_SURNAME, and LAN_TEST_CLASS for the student-login scenario."
  );
}

function record(path, duration, statusCode, error) {
  if (!samplesByPath.has(path)) {
    samplesByPath.set(path, { samples: [], statusCodes: {}, errors: 0 });
  }
  const stats = samplesByPath.get(path);
  stats.samples.push(duration);
  if (error) stats.errors++;
  else stats.statusCodes[statusCode] = (stats.statusCodes[statusCode] || 0) + 1;
}

function cookieFrom(response, existingCookie) {
  const setCookie = response.headers.get("set-cookie");
  if (!setCookie) return existingCookie;
  return setCookie.split(";", 1)[0];
}

async function request(path, { method = "GET", cookie, body } = {}) {
  const url = new URL(path, target);
  const started = Date.now();
  try {
    const response = await fetch(url, {
      method,
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
      headers: {
        ...(cookie ? { Cookie: cookie } : {}),
        ...(method !== "GET" ? { Origin: target.origin } : {}),
        ...(body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
      },
      body,
    });
    const duration = Date.now() - started;
    record(url.pathname, duration, response.status, false);
    return {
      status: response.status,
      cookie: cookieFrom(response, cookie),
    };
  } catch (error) {
    record(url.pathname, Date.now() - started, null, true);
    throw error;
  }
}

async function runHttpUser() {
  const response = await request(target.pathname + target.search);
  return response.status < 400;
}

async function runStudentUser() {
  let cookie;
  const landing = await request("/");
  cookie = landing.cookie;
  if (landing.status !== 200) return false;

  const login = await request("/login", {
    method: "POST",
    cookie,
    body: new URLSearchParams({
      admission_no: process.env.LAN_TEST_ADMISSION_NO,
      surname: process.env.LAN_TEST_SURNAME,
      student_class: process.env.LAN_TEST_CLASS,
    }).toString(),
  });
  cookie = login.cookie;
  if (login.status !== 302) return false;

  const dashboard = await request("/dashboard", { cookie });
  return dashboard.status === 200;
}

function percentile(samples, percentile) {
  const sorted = [...samples].sort((left, right) => left - right);
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * percentile) - 1)];
}

(async () => {
  const runUser = scenario === "student-login" ? runStudentUser : runHttpUser;
  await Promise.all(Array.from({ length: virtualUsers }, async () => {
    try {
      if (!(await runUser())) failedUsers++;
    } catch (error) {
      failedUsers++;
      console.error("Load-test user failed:", error.message);
    }
  }));

  const elapsedMilliseconds = Date.now() - startedAt;
  const requests = [...samplesByPath.entries()].map(([pathname, stats]) => ({
    path: pathname,
    count: stats.samples.length,
    statusCodes: stats.statusCodes,
    errors: stats.errors,
    averageMilliseconds: stats.samples.length
      ? Math.round(stats.samples.reduce((sum, duration) => sum + duration, 0) / stats.samples.length)
      : 0,
    p95Milliseconds: percentile(stats.samples, 0.95),
  }));
  const totalRequests = requests.reduce((sum, item) => sum + item.count, 0);
  console.log(JSON.stringify({
    target: target.origin,
    scenario,
    virtualUsers,
    totalRequests,
    failedUsers,
    elapsedMilliseconds,
    requestsPerSecond: elapsedMilliseconds
      ? Number((totalRequests * 1000 / elapsedMilliseconds).toFixed(2))
      : 0,
    requests,
  }, null, 2));
  if (failedUsers) process.exitCode = 1;
})();
