import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import jwt from "jsonwebtoken";
import { prisma } from "./prisma.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TEST_PORT = 3222;
const BASE_URL = `http://localhost:${TEST_PORT}`;
const JWT_SECRET = process.env.JWT_SECRET || "pulsemonitor_jwt_dev_secret_key_2026";

let passedCount = 0;
let failedCount = 0;

function assert(condition, testName, details = "") {
  if (!condition) {
    failedCount++;
    console.error(`❌ FAIL: ${testName} ${details ? `(${details})` : ""}`);
    throw new Error(`Assertion failed: ${testName}`);
  } else {
    passedCount++;
    console.log(`✅ PASS: ${testName}`);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function apiRequest(endpoint, { method = "GET", token = null, body = null, rawBody = null, headers = {} } = {}) {
  const reqHeaders = { ...headers };
  if (token) {
    reqHeaders["Authorization"] = `Bearer ${token}`;
  }
  if (body !== null) {
    reqHeaders["Content-Type"] = "application/json";
  }

  const res = await fetch(`${BASE_URL}${endpoint}`, {
    method,
    headers: reqHeaders,
    body: rawBody !== null ? rawBody : (body !== null ? JSON.stringify(body) : undefined),
  });

  let data = null;
  const contentType = res.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    try {
      data = await res.json();
    } catch {
      data = null;
    }
  } else {
    data = await res.text();
  }

  return { status: res.status, data, headers: res.headers };
}

async function runApiIntegrationTestSuite() {
  console.log("============================================================");
  console.log("      PULSEMONITOR API INTEGRATION & BEHAVIOR SUITE");
  console.log("============================================================\n");

  console.log(`Starting backend test server on port ${TEST_PORT}...`);
  const serverProc = spawn("node", ["server.js"], {
    cwd: __dirname,
    env: {
      ...process.env,
      PORT: String(TEST_PORT),
      ALLOWED_ORIGINS: "http://localhost:5173",
    },
    stdio: "pipe",
  });

  serverProc.stdout.on("data", (d) => {
    console.log("[SERVER]", d.toString().trim());
  });
  serverProc.stderr.on("data", (d) => {
    console.error("[SERVER ERR]", d.toString().trim());
  });
  serverProc.on("error", (err) => {
    console.error("[SERVER PROCESS ERROR]", err);
  });
  serverProc.on("exit", (code, signal) => {
    console.log(`[SERVER EXITED] code=${code}, signal=${signal}`);
  });

  // Poll health check until server is ready (up to 5s)
  let serverReady = false;
  for (let i = 0; i < 20; i++) {
    try {
      const h = await fetch(`${BASE_URL}/api/health`);
      if (h.status === 200) {
        serverReady = true;
        break;
      }
    } catch {
      await sleep(250);
    }
  }

  if (!serverReady) {
    throw new Error(`Test server failed to start on port ${TEST_PORT}`);
  }
  console.log(`Test server is healthy on port ${TEST_PORT}.`);

  // Verify database connectivity and ensure serverless DB is warm
  for (let attempt = 1; attempt <= 10; attempt++) {
    try {
      await prisma.user.count();
      break;
    } catch (dbErr) {
      if (attempt === 10) throw dbErr;
      await sleep(1500);
    }
  }
  console.log("Database connectivity verified.\n");

  const createdUserIds = [];

  try {
    const timestamp = Date.now();
    const rand = Math.random().toString(36).substring(7);

    // =========================================================================
    // 1. AUTHENTICATION & CREDENTIALS BEHAVIOR
    // =========================================================================
    console.log("--- [Suite 1] Authentication & User Lifecycle ---");
    const user1Email = `api_user1_${timestamp}_${rand}@example.com`;
    const user1Pass = "SecurePassword123!";
    let user1Token = null;
    let user1Id = null;

    // 1.1 Register User 1
    const reg1Res = await apiRequest("/api/auth/register", {
      method: "POST",
      body: { name: "User One", email: user1Email, password: user1Pass },
    });
    assert(
      reg1Res.status === 201,
      "User 1 registers successfully with 201 Created",
      `Status: ${reg1Res.status}, Body: ${JSON.stringify(reg1Res.data)}`
    );
    assert(typeof reg1Res.data.user.id === "number", "Registration response includes numeric user ID");
    assert(reg1Res.data.user.name === "User One", "Registration response includes user name");
    assert(reg1Res.data.user.email === user1Email, "Registration response includes user email");
    assert(reg1Res.data.user.passwordHash === undefined, "Registration response NEVER exposes passwordHash");
    user1Id = reg1Res.data.user.id;
    createdUserIds.push(user1Id);

    // 1.2 Duplicate email registration rejection
    const dupRes = await apiRequest("/api/auth/register", {
      method: "POST",
      body: { name: "Duplicate User", email: user1Email, password: "AnotherPassword123!" },
    });
    assert(dupRes.status === 409, "Register with existing email returns 409 Conflict");
    assert(dupRes.data.error === "Email already registered", "Conflict error message specifies email already registered");

    // 1.3 Successful Login
    const loginRes = await apiRequest("/api/auth/login", {
      method: "POST",
      body: { email: user1Email, password: user1Pass },
    });
    assert(loginRes.status === 200, "Login with valid credentials returns 200 OK");
    assert(Boolean(loginRes.data.token), "Login response returns JWT token");
    assert(loginRes.data.user.passwordHash === undefined, "Login response NEVER exposes passwordHash");
    user1Token = loginRes.data.token;

    // Verify JWT payload
    const decodedToken = jwt.decode(user1Token);
    assert(decodedToken.userId === user1Id, "JWT payload contains correct userId");
    assert(decodedToken.email === user1Email, "JWT payload contains correct email");

    // 1.4 Login with non-existent user
    const noUserRes = await apiRequest("/api/auth/login", {
      method: "POST",
      body: { email: `nonexistent_${timestamp}@example.com`, password: "SomePassword123!" },
    });
    assert(noUserRes.status === 401, "Login with non-existent email returns 401 Unauthorized");
    assert(noUserRes.data.error === "Invalid email or password", "Non-existent user error message is generic");

    // 1.5 Login with wrong password
    const wrongPassRes = await apiRequest("/api/auth/login", {
      method: "POST",
      body: { email: user1Email, password: "WrongPassword999!" },
    });
    assert(wrongPassRes.status === 401, "Login with incorrect password returns 401 Unauthorized");
    assert(wrongPassRes.data.error === "Invalid email or password", "Incorrect password error message is generic");

    // Register User 2 for cross-user data isolation tests
    const user2Email = `api_user2_${timestamp}_${rand}@example.com`;
    const reg2Res = await apiRequest("/api/auth/register", {
      method: "POST",
      body: { name: "User Two", email: user2Email, password: user1Pass },
    });
    assert(reg2Res.status === 201, "User 2 registers successfully for multi-tenant isolation");
    const user2Id = reg2Res.data.user.id;
    createdUserIds.push(user2Id);

    const login2Res = await apiRequest("/api/auth/login", {
      method: "POST",
      body: { email: user2Email, password: user1Pass },
    });
    const user2Token = login2Res.data.token;

    // =========================================================================
    // 2. MONITOR CRUD OPERATIONS & VALIDATION
    // =========================================================================
    console.log("\n--- [Suite 2] Monitor CRUD Operations & Edge Cases ---");

    // 2.1 Initial empty monitors list
    const emptyMonitorsRes = await apiRequest("/api/monitors", { token: user1Token });
    assert(emptyMonitorsRes.status === 200, "GET /api/monitors returns 200 OK");
    assert(Array.isArray(emptyMonitorsRes.data) && emptyMonitorsRes.data.length === 0, "Fresh user has empty monitors list");

    // 2.2 Validation failures on creation
    const badNameRes = await apiRequest("/api/monitors", {
      method: "POST",
      token: user1Token,
      body: { url: "https://example.com", interval: 5 },
    });
    assert(badNameRes.status === 400, "Create monitor without name returns 400 Bad Request");

    const badIntervalRes = await apiRequest("/api/monitors", {
      method: "POST",
      token: user1Token,
      body: { name: "Bad Interval", url: "https://example.com", interval: 3 },
    });
    assert(badIntervalRes.status === 400, "Create monitor with unsupported interval (3m) returns 400 Bad Request");

    // 2.3 Valid monitor creation (Healthy public endpoint)
    const createMonRes = await apiRequest("/api/monitors", {
      method: "POST",
      token: user1Token,
      body: { name: "Production API", url: "https://example.com", interval: 5 },
    });
    assert(createMonRes.status === 201, "POST /api/monitors creates monitor with 201 Created");
    const createdMon = createMonRes.data;
    assert(typeof createdMon.id === "number", "Created monitor has numeric ID");
    assert(createdMon.name === "Production API", "Created monitor has correct name");
    assert(createdMon.url === "https://example.com", "Created monitor has correct URL");
    assert(createdMon.interval === 5, "Created monitor has correct interval");
    assert(createdMon.status === "Healthy", "Created monitor status is Healthy");
    assert(createdMon.isPaused === false, "Created monitor is not paused");
    assert(createdMon.totalChecks === 1, "Immediate check initialized totalChecks = 1");
    assert(createdMon.successChecks === 1, "Immediate check initialized successChecks = 1");
    assert(createdMon.uptime === "100.00", "Initial uptime is 100.00%");
    assert(Array.isArray(createdMon.history) && createdMon.history.length === 1, "Monitor history contains initial check log");

    // 2.4 Verify monitor appears in GET /api/monitors
    const listRes = await apiRequest("/api/monitors", { token: user1Token });
    assert(listRes.status === 200, "GET /api/monitors returns 200 OK after creation");
    assert(listRes.data.length === 1 && listRes.data[0].id === createdMon.id, "List contains the newly created monitor");

    // 2.5 Update monitor (PUT)
    const updateRes = await apiRequest(`/api/monitors/${createdMon.id}`, {
      method: "PUT",
      token: user1Token,
      body: { name: "Production Gateway", url: "https://example.com", interval: 15 },
    });
    assert(
      updateRes.status === 200,
      "PUT /api/monitors/:id updates monitor with 200 OK",
      `Status: ${updateRes.status}, Body: ${JSON.stringify(updateRes.data)}`
    );
    assert(updateRes.data.name === "Production Gateway", "Updated name persisted");
    assert(updateRes.data.interval === 15, "Updated interval persisted");

    // 2.6 Update non-existent monitor
    const updateMissingRes = await apiRequest("/api/monitors/999999", {
      method: "PUT",
      token: user1Token,
      body: { name: "Ghost", url: "https://example.com", interval: 5 },
    });
    assert(updateMissingRes.status === 404, "PUT /api/monitors/:id on non-existent ID returns 404 Not Found");

    // 2.7 Update with invalid ID format
    const updateBadIdRes = await apiRequest("/api/monitors/invalid-id", {
      method: "PUT",
      token: user1Token,
      body: { name: "Test", url: "https://example.com", interval: 5 },
    });
    assert(updateBadIdRes.status === 400, "PUT /api/monitors/:id with non-numeric ID returns 400 Bad Request");

    // 2.8 Pause and unpause monitor (PATCH /pause)
    const pauseRes = await apiRequest(`/api/monitors/${createdMon.id}/pause`, {
      method: "PATCH",
      token: user1Token,
    });
    assert(pauseRes.status === 200, "PATCH /api/monitors/:id/pause toggles pause status with 200 OK");
    assert(pauseRes.data.isPaused === true, "Monitor is now paused (isPaused: true)");

    const unpauseRes = await apiRequest(`/api/monitors/${createdMon.id}/pause`, {
      method: "PATCH",
      token: user1Token,
    });
    assert(unpauseRes.status === 200, "PATCH /api/monitors/:id/pause unpauses monitor");
    assert(unpauseRes.data.isPaused === false, "Monitor is unpaused (isPaused: false)");

    const pauseMissingRes = await apiRequest("/api/monitors/999999/pause", {
      method: "PATCH",
      token: user1Token,
    });
    assert(pauseMissingRes.status === 404, "Pause on non-existent monitor returns 404 Not Found");

    const pauseBadIdRes = await apiRequest("/api/monitors/bad-id/pause", {
      method: "PATCH",
      token: user1Token,
    });
    assert(pauseBadIdRes.status === 400, "Pause with invalid ID format returns 400 Bad Request");

    // 2.9 Delete monitor
    const delMissingRes = await apiRequest("/api/monitors/999999", {
      method: "DELETE",
      token: user1Token,
    });
    assert(delMissingRes.status === 404, "DELETE /api/monitors/:id on non-existent ID returns 404 Not Found");

    const delBadIdRes = await apiRequest("/api/monitors/-12", {
      method: "DELETE",
      token: user1Token,
    });
    assert(delBadIdRes.status === 400, "DELETE /api/monitors/:id with negative ID returns 400 Bad Request");

    // Create a second monitor before deleting the first
    const createMon2Res = await apiRequest("/api/monitors", {
      method: "POST",
      token: user1Token,
      body: { name: "Staging Service", url: "https://example.com/api", interval: 1 },
    });
    const mon2 = createMon2Res.data;

    const delRes = await apiRequest(`/api/monitors/${createdMon.id}`, {
      method: "DELETE",
      token: user1Token,
    });
    assert(delRes.status === 200, "DELETE /api/monitors/:id deletes monitor successfully");

    const listAfterDel = await apiRequest("/api/monitors", { token: user1Token });
    assert(listAfterDel.data.length === 1 && listAfterDel.data[0].id === mon2.id, "Deleted monitor removed; remaining monitor intact");

    // Also create a monitor for User 2 for multi-tenant incident & notification tests
    const createMonUser2Res = await apiRequest("/api/monitors", {
      method: "POST",
      token: user2Token,
      body: { name: "User 2 Monitor", url: "https://example.com/u2", interval: 5 },
    });
    const monUser2 = createMonUser2Res.data;

    // =========================================================================
    // 3. INCIDENTS REPORTING & RETRIEVAL
    // =========================================================================
    console.log("\n--- [Suite 3] Incidents Reporting & Cross-User Isolation ---");

    // 3.1 Incidents endpoint requires authentication
    const unauthIncidents = await apiRequest("/api/incidents");
    assert(unauthIncidents.status === 401, "GET /api/incidents without auth token returns 401 Unauthorized");

    // Seed test incidents via Prisma
    const inc1Open = await prisma.incident.create({
      data: {
        monitorId: mon2.id,
        status: "Open",
        startedAt: new Date(Date.now() - 60000),
      },
    });

    const inc1Resolved = await prisma.incident.create({
      data: {
        monitorId: mon2.id,
        status: "Resolved",
        startedAt: new Date(Date.now() - 180000),
        resolvedAt: new Date(Date.now() - 120000),
      },
    });

    // Seed incident for User 2
    const inc2 = await prisma.incident.create({
      data: {
        monitorId: monUser2.id,
        status: "Open",
        startedAt: new Date(),
      },
    });

    // 3.2 List incidents for User 1
    const incidentsRes = await apiRequest("/api/incidents", { token: user1Token });
    assert(incidentsRes.status === 200, "GET /api/incidents returns 200 OK");
    assert(Array.isArray(incidentsRes.data), "Incidents response is an array");
    assert(incidentsRes.data.length === 2, "User 1 receives exactly their 2 incidents");

    // Verify ordering by startedAt desc
    const firstInc = incidentsRes.data[0];
    const secondInc = incidentsRes.data[1];
    assert(new Date(firstInc.startedAt) >= new Date(secondInc.startedAt), "Incidents are ordered descending by startedAt");
    assert(firstInc.monitorName === "Staging Service", "Incident includes joined monitorName");
    assert(firstInc.status === "Open" && secondInc.status === "Resolved", "Correct incident statuses formatted");
    assert(secondInc.resolvedAt !== null, "Resolved incident has resolvedAt timestamp");

    // 3.3 Verify User 2 cannot see User 1's incidents
    const incidentsResUser2 = await apiRequest("/api/incidents", { token: user2Token });
    assert(incidentsResUser2.data.length === 1 && incidentsResUser2.data[0].id === inc2.id, "User 2 only sees User 2's incidents");

    // =========================================================================
    // 4. NOTIFICATIONS MANAGEMENT & READ STATUS
    // =========================================================================
    console.log("\n--- [Suite 4] Notifications API & Mark as Read ---");

    // 4.1 Notifications require authentication
    const unauthNotifs = await apiRequest("/api/notifications");
    assert(unauthNotifs.status === 401, "GET /api/notifications without auth returns 401 Unauthorized");

    // Seed notifications
    const notif1 = await prisma.notification.create({
      data: {
        userId: user1Id,
        monitorId: mon2.id,
        incidentId: inc1Open.id,
        type: "INCIDENT_OPENED",
        title: "Monitor Outage",
        message: "Staging Service is down",
        isRead: false,
      },
    });

    const notif2 = await prisma.notification.create({
      data: {
        userId: user1Id,
        monitorId: mon2.id,
        incidentId: inc1Resolved.id,
        type: "INCIDENT_RESOLVED",
        title: "Monitor Restored",
        message: "Staging Service has recovered",
        isRead: false,
      },
    });

    const notifUser2 = await prisma.notification.create({
      data: {
        userId: user2Id,
        monitorId: monUser2.id,
        incidentId: inc2.id,
        type: "INCIDENT_OPENED",
        title: "User 2 Outage",
        message: "User 2 monitor is down",
        isRead: false,
      },
    });

    // 4.2 List notifications for User 1
    const notifsListRes = await apiRequest("/api/notifications", { token: user1Token });
    assert(notifsListRes.status === 200, "GET /api/notifications returns 200 OK");
    assert(notifsListRes.data.length === 2, "User 1 has 2 seeded notifications");
    assert(notifsListRes.data[0].title && notifsListRes.data[0].type, "Notification formatted with title and type");
    assert(notifsListRes.data.every((n) => n.userId === user1Id), "All returned notifications belong to User 1");

    // 4.3 Mark single notification as read
    const readBadIdRes = await apiRequest("/api/notifications/invalid/read", {
      method: "PATCH",
      token: user1Token,
    });
    assert(readBadIdRes.status === 400, "Mark notification as read with non-numeric ID returns 400 Bad Request");

    const readMissingRes = await apiRequest("/api/notifications/999999/read", {
      method: "PATCH",
      token: user1Token,
    });
    assert(readMissingRes.status === 404, "Mark non-existent notification as read returns 404 Not Found");

    // User 2 cannot mark User 1's notification as read
    const crossReadRes = await apiRequest(`/api/notifications/${notif1.id}/read`, {
      method: "PATCH",
      token: user2Token,
    });
    assert(crossReadRes.status === 404, "User 2 cannot mark User 1's notification as read (returns 404 Not Found)");

    // User 1 marks notif1 as read
    const markReadRes = await apiRequest(`/api/notifications/${notif1.id}/read`, {
      method: "PATCH",
      token: user1Token,
    });
    assert(markReadRes.status === 200, "PATCH /api/notifications/:id/read returns 200 OK");
    assert(markReadRes.data.isRead === true, "Notification isRead updated to true");

    // 4.4 Mark all notifications as read (read-all)
    const readAllRes = await apiRequest("/api/notifications/read-all", {
      method: "PATCH",
      token: user1Token,
    });
    assert(readAllRes.status === 200, "PATCH /api/notifications/read-all returns 200 OK");
    assert(readAllRes.data.message === "All notifications marked as read", "read-all success message returned");

    // Verify all User 1 notifications are now marked read
    const afterReadAll = await apiRequest("/api/notifications", { token: user1Token });
    assert(afterReadAll.data.every((n) => n.isRead === true), "All User 1 notifications confirmed read");

    // Verify User 2's notification was untouched
    const user2NotifsAfter = await apiRequest("/api/notifications", { token: user2Token });
    assert(user2NotifsAfter.data.length === 1 && user2NotifsAfter.data[0].isRead === false, "User 2's notification remains unread");

    // =========================================================================
    // 5. ANALYTICS CALCULATIONS & MULTI-TENANCY
    // =========================================================================
    console.log("\n--- [Suite 5] Analytics Endpoints & Edge Cases ---");

    // 5.1 Analytics requires authentication
    const unauthAnalytics = await apiRequest("/api/analytics");
    assert(unauthAnalytics.status === 401, "GET /api/analytics without auth returns 401 Unauthorized");

    // 5.2 Edge case: User with 0 monitors
    const user3Email = `api_user3_zero_${timestamp}_${rand}@example.com`;
    const reg3Res = await apiRequest("/api/auth/register", {
      method: "POST",
      body: { name: "User Zero", email: user3Email, password: user1Pass },
    });
    createdUserIds.push(reg3Res.data.user.id);
    const login3Res = await apiRequest("/api/auth/login", {
      method: "POST",
      body: { email: user3Email, password: user1Pass },
    });
    const user3Token = login3Res.data.token;

    const zeroAnalyticsRes = await apiRequest("/api/analytics", { token: user3Token });
    assert(zeroAnalyticsRes.status === 200, "Analytics for user with 0 monitors returns 200 OK");
    assert(zeroAnalyticsRes.data.overview.totalMonitors === 0, "Zero user has totalMonitors = 0");
    assert(zeroAnalyticsRes.data.overview.overallUptime === 0, "Zero user has overallUptime = 0");
    assert(zeroAnalyticsRes.data.overview.totalChecks === 0, "Zero user has totalChecks = 0");
    assert(zeroAnalyticsRes.data.overview.avgResponseTime === 0, "Zero user has avgResponseTime = 0");
    assert(Array.isArray(zeroAnalyticsRes.data.monitorPerformance) && zeroAnalyticsRes.data.monitorPerformance.length === 0, "Zero user has empty monitorPerformance");
    assert(Array.isArray(zeroAnalyticsRes.data.latencySeries) && zeroAnalyticsRes.data.latencySeries.length === 0, "Zero user has empty latencySeries");

    // 5.3 User 1 with seeded check logs and statistics
    // Add check logs to User 1's monitor mon2
    await prisma.checkLog.createMany({
      data: [
        { monitorId: mon2.id, latency: 120, statusCode: 200, status: "Healthy" },
        { monitorId: mon2.id, latency: 180, statusCode: 200, status: "Healthy" },
        { monitorId: mon2.id, latency: null, statusCode: 500, status: "Down" },
      ],
    });

    // Update mon2 check counters
    await prisma.monitor.update({
      where: { id: mon2.id },
      data: {
        totalChecks: 10,
        successChecks: 8,
        status: "Healthy",
      },
    });

    const user1AnalyticsRes = await apiRequest("/api/analytics", { token: user1Token });
    assert(user1AnalyticsRes.status === 200, "GET /api/analytics returns 200 OK for user with data");
    const overview = user1AnalyticsRes.data.overview;
    assert(overview.totalMonitors === 1, "Analytics reports correct totalMonitors = 1");
    assert(overview.totalChecks === 10, "Analytics reports correct totalChecks = 10");
    assert(overview.successChecks === 8, "Analytics reports correct successChecks = 8");
    assert(overview.failedChecks === 2, "Analytics calculates failedChecks = 2 (10 - 8)");
    assert(overview.overallUptime === 80, "Analytics calculates overallUptime = 80.00%");
    assert(overview.avgResponseTime > 0, "Analytics calculates numeric global avgResponseTime");

    // Monitor performance breakdown
    const perf = user1AnalyticsRes.data.monitorPerformance;
    assert(Array.isArray(perf) && perf.length === 1, "monitorPerformance contains 1 monitor");
    assert(perf[0].uptime === "80.00", "Individual monitor uptime formatted as '80.00'");
    assert(perf[0].name === "Staging Service", "Monitor performance includes monitor name");
    assert(perf[0].totalChecks === 10 && perf[0].failedChecks === 2, "Monitor performance checks breakdown accurate");

    // Latency series
    const series = user1AnalyticsRes.data.latencySeries;
    assert(Array.isArray(series) && series.length > 0, "latencySeries contains data points");
    assert(typeof series[0].timestamp === "string", "Latency series item contains ISO timestamp");
    assert(series[0].monitorName === "Staging Service", "Latency series item includes monitor name");

    // 5.4 Cross-user analytics isolation
    const user2AnalyticsRes = await apiRequest("/api/analytics", { token: user2Token });
    assert(user2AnalyticsRes.data.overview.totalMonitors === 1, "User 2 analytics reflects only User 2 monitors");
    assert(user2AnalyticsRes.data.monitorPerformance[0].name === "User 2 Monitor", "User 2 performance reflects only User 2 monitors");

    // =========================================================================
    // 6. ROUTING, ERROR MIDDLEWARE & SYSTEM RESILIENCE
    // =========================================================================
    console.log("\n--- [Suite 6] Error Handling, 404 Routing & Health Check ---");

    // 6.1 Route Not Found (404)
    const notFoundGet = await apiRequest("/api/nonexistent-endpoint-xyz");
    assert(notFoundGet.status === 404, "GET /api/nonexistent-endpoint returns 404 Not Found");
    assert(notFoundGet.data.error === "Route not found", "404 response body has error: 'Route not found'");

    const notFoundPost = await apiRequest("/api/unknown-action", { method: "POST", body: {} });
    assert(notFoundPost.status === 404, "POST /api/unknown-action returns 404 Not Found");
    assert(notFoundPost.data.error === "Route not found", "POST 404 response body has error: 'Route not found'");

    // 6.2 Malformed JSON syntax in request body
    const badJsonRes = await apiRequest("/api/auth/register", {
      method: "POST",
      rawBody: "{\"name\": \"broken-json",
      headers: { "Content-Type": "application/json" },
    });
    assert(badJsonRes.status === 400, "Malformed JSON request body caught with 400 Bad Request");
    assert(badJsonRes.data.error === "Invalid JSON payload", "Express JSON parser error mapped to safe 'Invalid JSON payload'");

    // 6.3 Health check endpoint
    const healthRes = await apiRequest("/api/health");
    assert(healthRes.status === 200, "GET /api/health returns 200 OK");
    assert(healthRes.data.status === "ok", "Health endpoint returns { status: 'ok' }");

    console.log("\n============================================================");
    console.log(`🎉 ALL API INTEGRATION TESTS PASSED: ${passedCount} PASSED, ${failedCount} FAILED`);
    console.log("============================================================\n");
  } finally {
    console.log("Cleaning up test data from database...");
    if (createdUserIds.length > 0) {
      try {
        await prisma.user.deleteMany({
          where: { id: { in: createdUserIds } },
        });
        console.log(`Cleaned up ${createdUserIds.length} test users and all cascading relations.`);
      } catch (cleanupErr) {
        console.error("Test data cleanup error:", cleanupErr.message || cleanupErr);
      }
    }

    try {
      await prisma.$disconnect();
    } catch {}

    console.log("Shutting down test backend process...");
    serverProc.kill();
  }
}

runApiIntegrationTestSuite().catch((err) => {
  console.error("\n❌ Fatal API integration test suite failure:", err);
  process.exit(1);
});
