/**
 * In-memory Prisma double for deterministic offline unit and API integration tests.
 * Never connects to PostgreSQL or touches production data.
 */
export function createMockPrisma() {
  let seq = {
    user: 1,
    monitor: 1,
    incident: 1,
    checkLog: 1,
    notification: 1,
    analysis: 1,
  };

  const state = {
    users: new Map(),
    monitors: new Map(),
    incidents: new Map(),
    checkLogs: [],
    notifications: new Map(),
    analyses: new Map(), // keyed by incidentId
    healthyDb: true,
    failCheckLogCreate: false,
  };

  const cloneState = () => ({
    users: new Map(Array.from(state.users.entries()).map(([k, v]) => [k, { ...v }])),
    monitors: new Map(Array.from(state.monitors.entries()).map(([k, v]) => [k, { ...v }])),
    incidents: new Map(Array.from(state.incidents.entries()).map(([k, v]) => [k, { ...v }])),
    checkLogs: state.checkLogs.map((l) => ({ ...l })),
    notifications: new Map(Array.from(state.notifications.entries()).map(([k, v]) => [k, { ...v }])),
    analyses: new Map(Array.from(state.analyses.entries()).map(([k, v]) => [k, { ...v }])),
  });

  const restoreState = (snapshot) => {
    state.users = snapshot.users;
    state.monitors = snapshot.monitors;
    state.incidents = snapshot.incidents;
    state.checkLogs = snapshot.checkLogs;
    state.notifications = snapshot.notifications;
    state.analyses = snapshot.analyses;
  };

  const matchesMonitorWhere = (m, where = {}) => {
    if (!where) return true;
    if (where.id !== undefined) {
      if (typeof where.id === "number" && m.id !== where.id) return false;
      if (where.id?.gt !== undefined && !(m.id > where.id.gt)) return false;
    }
    if (where.userId !== undefined && m.userId !== where.userId) return false;
    if (where.isPaused !== undefined && m.isPaused !== where.isPaused) return false;
    return true;
  };

  const attachMonitorIncludes = (m, include = {}) => {
    const out = { ...m };
    if (include?.user) {
      const u = state.users.get(m.userId);
      out.user = u
        ? include.user.select
          ? Object.fromEntries(
              Object.keys(include.user.select)
                .filter((k) => include.user.select[k])
                .map((k) => [k, u[k]])
            )
          : { ...u }
        : null;
    }
    if (include?.checkLogs) {
      let logs = state.checkLogs.filter((l) => l.monitorId === m.id);
      if (include.checkLogs.orderBy?.createdAt === "desc") {
        logs.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
      } else if (include.checkLogs.orderBy?.createdAt === "asc") {
        logs.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
      }
      if (typeof include.checkLogs.take === "number") {
        logs = logs.slice(0, include.checkLogs.take);
      }
      out.checkLogs = logs.map((l) => ({ ...l }));
    }
    return out;
  };

  const prisma = {
    __state: state,
    $queryRaw: async () => {
      if (!state.healthyDb) {
        throw new Error("Database connection lost");
      }
      return [{ "?column?": 1 }];
    },
    $disconnect: async () => {},
    $transaction: async (callback) => {
      const snapshot = cloneState();
      try {
        return await callback(prisma);
      } catch (err) {
        restoreState(snapshot);
        throw err;
      }
    },
    user: {
      findUnique: async ({ where, select } = {}) => {
        let user = null;
        if (where?.id !== undefined) {
          user = state.users.get(where.id) || null;
        } else if (where?.email !== undefined) {
          user = Array.from(state.users.values()).find((u) => u.email === where.email) || null;
        }
        if (!user) return null;
        if (select) {
          return Object.fromEntries(
            Object.keys(select)
              .filter((k) => select[k])
              .map((k) => [k, user[k]])
          );
        }
        return { ...user };
      },
      create: async ({ data }) => {
        const now = new Date();
        const user = {
          id: seq.user++,
          name: data.name,
          email: data.email,
          passwordHash: data.passwordHash,
          createdAt: now,
          updatedAt: now,
        };
        state.users.set(user.id, user);
        return { ...user };
      },
    },
    monitor: {
      findMany: async ({ where, take, orderBy, include } = {}) => {
        let rows = Array.from(state.monitors.values()).filter((m) =>
          matchesMonitorWhere(m, where)
        );
        if (orderBy?.id === "asc") {
          rows.sort((a, b) => a.id - b.id);
        } else if (orderBy?.id === "desc") {
          rows.sort((a, b) => b.id - a.id);
        }
        if (typeof take === "number") {
          rows = rows.slice(0, take);
        }
        return rows.map((m) => attachMonitorIncludes(m, include));
      },
      findFirst: async ({ where, include } = {}) => {
        const found = Array.from(state.monitors.values()).find((m) =>
          matchesMonitorWhere(m, where)
        );
        return found ? attachMonitorIncludes(found, include) : null;
      },
      findUnique: async ({ where, include } = {}) => {
        const found = where?.id !== undefined ? state.monitors.get(where.id) : null;
        return found ? attachMonitorIncludes(found, include) : null;
      },
      create: async ({ data, include }) => {
        const now = new Date();
        const monitor = {
          id: seq.monitor++,
          userId: data.userId,
          name: data.name,
          url: data.url,
          interval: data.interval ?? 5,
          isPaused: data.isPaused ?? false,
          status: data.status ?? "Healthy",
          responseTime: data.responseTime ?? null,
          statusCode: data.statusCode ?? null,
          lastChecked: data.lastChecked ?? null,
          totalChecks: data.totalChecks ?? 0,
          successChecks: data.successChecks ?? 0,
          createdAt: now,
          updatedAt: now,
        };
        state.monitors.set(monitor.id, monitor);
        if (data.checkLogs?.create) {
          const logData = data.checkLogs.create;
          state.checkLogs.push({
            id: seq.checkLog++,
            monitorId: monitor.id,
            latency: logData.latency ?? null,
            statusCode: logData.statusCode ?? null,
            status: logData.status,
            createdAt: logData.createdAt ?? now,
          });
        }
        return attachMonitorIncludes(monitor, include);
      },
      update: async ({ where, data, include }) => {
        const existing = state.monitors.get(where.id);
        if (!existing) {
          const err = new Error("Record to update not found");
          err.code = "P2025";
          throw err;
        }
        const updated = {
          ...existing,
          ...(data.name !== undefined ? { name: data.name } : {}),
          ...(data.url !== undefined ? { url: data.url } : {}),
          ...(data.interval !== undefined ? { interval: data.interval } : {}),
          ...(data.isPaused !== undefined ? { isPaused: data.isPaused } : {}),
          ...(data.status !== undefined ? { status: data.status } : {}),
          ...(data.responseTime !== undefined ? { responseTime: data.responseTime } : {}),
          ...(data.statusCode !== undefined ? { statusCode: data.statusCode } : {}),
          ...(data.lastChecked !== undefined ? { lastChecked: data.lastChecked } : {}),
          ...(data.totalChecks?.increment !== undefined
            ? { totalChecks: existing.totalChecks + data.totalChecks.increment }
            : typeof data.totalChecks === "number"
              ? { totalChecks: data.totalChecks }
              : {}),
          ...(data.successChecks?.increment !== undefined
            ? { successChecks: existing.successChecks + data.successChecks.increment }
            : typeof data.successChecks === "number"
              ? { successChecks: data.successChecks }
              : {}),
          updatedAt: new Date(),
        };
        state.monitors.set(updated.id, updated);

        if (data.checkLogs?.create) {
          if (state.failCheckLogCreate) {
            throw new Error("Simulated CheckLog persistence failure");
          }
          const logData = data.checkLogs.create;
          state.checkLogs.push({
            id: seq.checkLog++,
            monitorId: updated.id,
            latency: logData.latency ?? null,
            statusCode: logData.statusCode ?? null,
            status: logData.status,
            createdAt: logData.createdAt ?? new Date(),
          });
        }
        return attachMonitorIncludes(updated, include);
      },
      delete: async ({ where }) => {
        const existing = state.monitors.get(where.id);
        if (!existing) {
          const err = new Error("Record to delete does not exist");
          err.code = "P2025";
          throw err;
        }
        state.monitors.delete(where.id);
        // Cascade delete checkLogs, incidents, analyses, notifications
        state.checkLogs = state.checkLogs.filter((l) => l.monitorId !== where.id);
        for (const [incId, inc] of state.incidents.entries()) {
          if (inc.monitorId === where.id) {
            state.incidents.delete(incId);
            state.analyses.delete(incId);
          }
        }
        for (const [nId, notif] of state.notifications.entries()) {
          if (notif.monitorId === where.id) {
            state.notifications.delete(nId);
          }
        }
        return { ...existing };
      },
    },
    incident: {
      findMany: async ({ where, orderBy, include } = {}) => {
        let rows = Array.from(state.incidents.values()).filter((inc) => {
          if (where?.monitorId !== undefined && inc.monitorId !== where.monitorId) return false;
          if (where?.status !== undefined && inc.status !== where.status) return false;
          if (where?.monitor?.userId !== undefined) {
            const mon = state.monitors.get(inc.monitorId);
            if (!mon || mon.userId !== where.monitor.userId) return false;
          }
          return true;
        });
        if (orderBy?.startedAt === "desc") {
          rows.sort((a, b) => new Date(b.startedAt) - new Date(a.startedAt));
        }
        return rows.map((inc) => {
          const out = { ...inc };
          if (include?.monitor) {
            const mon = state.monitors.get(inc.monitorId);
            out.monitor = mon
              ? include.monitor.select
                ? Object.fromEntries(
                    Object.keys(include.monitor.select)
                      .filter((k) => include.monitor.select[k])
                      .map((k) => [k, mon[k]])
                  )
                : { ...mon }
              : null;
          }
          return out;
        });
      },
      findFirst: async ({ where, orderBy, include } = {}) => {
        let rows = Array.from(state.incidents.values()).filter((inc) => {
          if (where?.id !== undefined && inc.id !== where.id) return false;
          if (where?.monitorId !== undefined && inc.monitorId !== where.monitorId) return false;
          if (where?.status !== undefined && inc.status !== where.status) return false;
          if (where?.monitor?.userId !== undefined) {
            const mon = state.monitors.get(inc.monitorId);
            if (!mon || mon.userId !== where.monitor.userId) return false;
          }
          return true;
        });
        if (orderBy?.startedAt === "desc") {
          rows.sort((a, b) => new Date(b.startedAt) - new Date(a.startedAt));
        }
        const inc = rows[0];
        if (!inc) return null;
        const out = { ...inc };
        if (include?.analysis) {
          const a = state.analyses.get(inc.id) || null;
          out.analysis = a ? { ...a } : null;
        }
        if (include?.monitor) {
          const mon = state.monitors.get(inc.monitorId);
          out.monitor = mon ? attachMonitorIncludes(mon, include.monitor.include) : null;
        }
        return out;
      },
      create: async ({ data }) => {
        const now = new Date();
        const inc = {
          id: seq.incident++,
          monitorId: data.monitorId,
          status: data.status ?? "Open",
          startedAt: data.startedAt ?? now,
          resolvedAt: data.resolvedAt ?? null,
          createdAt: now,
          updatedAt: now,
        };
        state.incidents.set(inc.id, inc);
        return { ...inc };
      },
      update: async ({ where, data }) => {
        const existing = state.incidents.get(where.id);
        if (!existing) {
          const err = new Error("Incident not found");
          err.code = "P2025";
          throw err;
        }
        const updated = {
          ...existing,
          ...data,
          updatedAt: new Date(),
        };
        state.incidents.set(updated.id, updated);
        return { ...updated };
      },
    },
    checkLog: {
      createMany: async ({ data = [] }) => {
        for (const item of data) {
          state.checkLogs.push({
            id: seq.checkLog++,
            monitorId: item.monitorId,
            latency: item.latency ?? null,
            statusCode: item.statusCode ?? null,
            status: item.status,
            createdAt: item.createdAt ?? new Date(),
          });
        }
        return { count: data.length };
      },
      findMany: async ({ where, orderBy, take, include } = {}) => {
        let rows = state.checkLogs.filter((l) => {
          if (where?.monitorId !== undefined && l.monitorId !== where.monitorId) return false;
          if (where?.monitor?.userId !== undefined) {
            const mon = state.monitors.get(l.monitorId);
            if (!mon || mon.userId !== where.monitor.userId) return false;
          }
          if (where?.latency?.not === null && l.latency === null) return false;
          return true;
        });
        if (orderBy?.createdAt === "desc") {
          rows.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
        } else if (orderBy?.createdAt === "asc") {
          rows.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
        }
        if (typeof take === "number") {
          rows = rows.slice(0, take);
        }
        return rows.map((l) => {
          const out = { ...l };
          if (include?.monitor) {
            const mon = state.monitors.get(l.monitorId);
            out.monitor = mon
              ? include.monitor.select
                ? Object.fromEntries(
                    Object.keys(include.monitor.select)
                      .filter((k) => include.monitor.select[k])
                      .map((k) => [k, mon[k]])
                  )
                : { ...mon }
              : null;
          }
          return out;
        });
      },
      aggregate: async ({ where, _avg } = {}) => {
        const rows = state.checkLogs.filter((l) => {
          if (where?.monitor?.userId !== undefined) {
            const mon = state.monitors.get(l.monitorId);
            if (!mon || mon.userId !== where.monitor.userId) return false;
          }
          if (where?.latency?.not === null && (l.latency === null || l.latency === undefined)) {
            return false;
          }
          return true;
        });
        if (_avg?.latency) {
          if (rows.length === 0) return { _avg: { latency: null } };
          const sum = rows.reduce((acc, r) => acc + r.latency, 0);
          return { _avg: { latency: sum / rows.length } };
        }
        return { _avg: {} };
      },
    },
    notification: {
      findMany: async ({ where, orderBy, take } = {}) => {
        let rows = Array.from(state.notifications.values()).filter((n) => {
          if (where?.userId !== undefined && n.userId !== where.userId) return false;
          if (where?.isRead !== undefined && n.isRead !== where.isRead) return false;
          return true;
        });
        if (orderBy?.createdAt === "desc") {
          rows.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
        }
        if (typeof take === "number") {
          rows = rows.slice(0, take);
        }
        return rows.map((n) => ({ ...n }));
      },
      findFirst: async ({ where } = {}) => {
        const found = Array.from(state.notifications.values()).find((n) => {
          if (where?.id !== undefined && n.id !== where.id) return false;
          if (where?.userId !== undefined && n.userId !== where.userId) return false;
          return true;
        });
        return found ? { ...found } : null;
      },
      create: async ({ data }) => {
        const now = new Date();
        const notif = {
          id: seq.notification++,
          userId: data.userId,
          monitorId: data.monitorId ?? null,
          incidentId: data.incidentId ?? null,
          type: data.type,
          title: data.title,
          message: data.message,
          isRead: data.isRead ?? false,
          createdAt: data.createdAt ?? now,
        };
        state.notifications.set(notif.id, notif);
        return { ...notif };
      },
      update: async ({ where, data }) => {
        const existing = state.notifications.get(where.id);
        if (!existing) {
          const err = new Error("Notification not found");
          err.code = "P2025";
          throw err;
        }
        const updated = { ...existing, ...data };
        state.notifications.set(updated.id, updated);
        return { ...updated };
      },
      updateMany: async ({ where, data }) => {
        let count = 0;
        for (const [id, n] of state.notifications.entries()) {
          if (where?.userId !== undefined && n.userId !== where.userId) continue;
          if (where?.isRead !== undefined && n.isRead !== where.isRead) continue;
          state.notifications.set(id, { ...n, ...data });
          count++;
        }
        return { count };
      },
    },
    incidentAnalysis: {
      create: async ({ data }) => {
        if (state.analyses.has(data.incidentId)) {
          const err = new Error("Unique constraint failed on incidentId");
          err.code = "P2002";
          throw err;
        }
        const now = new Date();
        const rec = {
          id: seq.analysis++,
          incidentId: data.incidentId,
          status: data.status ?? "PENDING",
          classification: data.classification ?? null,
          severity: data.severity ?? null,
          summary: data.summary ?? null,
          probableCause: data.probableCause ?? null,
          recommendations: data.recommendations ?? null,
          confidence: data.confidence ?? null,
          errorMessage: data.errorMessage ?? null,
          provider: data.provider ?? null,
          model: data.model ?? null,
          createdAt: now,
          updatedAt: now,
        };
        state.analyses.set(data.incidentId, rec);
        return { ...rec };
      },
      update: async ({ where, data }) => {
        const existing = state.analyses.get(where.incidentId);
        if (!existing) {
          const err = new Error("IncidentAnalysis not found");
          err.code = "P2025";
          throw err;
        }
        const updated = {
          ...existing,
          ...data,
          updatedAt: new Date(),
        };
        state.analyses.set(where.incidentId, updated);
        return { ...updated };
      },
    },
  };

  return prisma;
}
