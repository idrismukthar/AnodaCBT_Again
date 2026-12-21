const http = require("http");

const baseUrl = process.env.LAN_TEST_URL || "http://127.0.0.1:3000";
const targetCount = Number(process.env.LAN_TEST_USERS || 20);
const target = new URL(baseUrl);
const startedAt = Date.now();
let completed = 0;
let failed = 0;
let totalMilliseconds = 0;
const samples = [];

function requestOne(index) {
  return new Promise((resolve) => {
    const requestStarted = Date.now();
    const request = http.get({
      hostname: target.hostname,
      port: target.port || 80,
      path: target.pathname,
      timeout: 15000,
    }, (response) => {
      response.resume();
      response.on("end", () => {
        const duration = Date.now() - requestStarted;
        completed++;
        totalMilliseconds += duration;
        samples.push(duration);
        if (response.statusCode >= 400) failed++;
        resolve();
      });
    });
    request.on("timeout", () => request.destroy(new Error("timeout")));
    request.on("error", (error) => {
      const duration = Date.now() - requestStarted;
      completed++;
      failed++;
      totalMilliseconds += duration;
      samples.push(duration);
      resolve();
    });
  });
}

(async () => {
  await Promise.all(Array.from({ length: targetCount }, (_, index) => requestOne(index)));
  samples.sort((left, right) => left - right);
  const p95Index = Math.min(samples.length - 1, Math.ceil(samples.length * 0.95) - 1);
  const report = {
    target: baseUrl,
    concurrentRequests: targetCount,
    completed,
    failed,
    elapsedMilliseconds: Date.now() - startedAt,
    averageMilliseconds: completed ? Math.round(totalMilliseconds / completed) : 0,
    p95Milliseconds: samples[p95Index] || 0,
  };
  console.log(JSON.stringify(report, null, 2));
  if (failed) process.exitCode = 1;
})();
