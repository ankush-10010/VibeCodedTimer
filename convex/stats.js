import { mutation, query } from "./_generated/server";
import { v } from "convex/values";

const DEFAULT_STREAK_DAYS = 90;
const MAX_STREAK_DAYS = 365;
const DEFAULT_STATS_LIMIT = 400;
const MAX_STATS_LIMIT = 500;
const MAX_IMPORT_BATCH_SIZE = 500;

/**
 * Clamp an optional numeric limit/days argument to a safe integer range.
 */
function clampLimit(value, defaultValue, minValue, maxValue) {
  if (value === undefined || typeof value !== "number" || Number.isNaN(value)) {
    return defaultValue;
  }
  if (value === Infinity) {
    return maxValue;
  }
  if (value === -Infinity) {
    return minValue;
  }
  return Math.min(maxValue, Math.max(minValue, Math.floor(value)));
}

function areNumberArraysEqual(a = [], b = []) {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function areNumberRecordsEqual(a = {}, b = {}) {
  if (a === b) return true;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || a[key] !== b[key]) {
      return false;
    }
  }
  return true;
}

function isValidDateStr(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const [yearStr, monthStr, dayStr] = date.split("-");
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

function sumNumbers(values) {
  let total = 0;
  for (const value of values) {
    total += value;
  }
  return total;
}

function mergeTags(existingTags = {}, incomingTags) {
  const merged = { ...existingTags };
  if (!incomingTags) {
    return merged;
  }
  for (const [tag, duration] of Object.entries(incomingTags)) {
    const prev = merged[tag];
    if (prev === undefined || duration > prev) {
      merged[tag] = duration;
    }
  }
  return merged;
}

function mergeLaps(existingLaps = [], incomingLaps, existingTotalMs, incomingTotalMs) {
  if (!incomingLaps || incomingLaps.length === 0) {
    return existingLaps;
  }
  if (existingLaps.length === 0) {
    return incomingLaps;
  }
  if (incomingTotalMs > existingTotalMs) {
    return incomingLaps;
  }
  if (incomingLaps.length > existingLaps.length) {
    return incomingLaps;
  }
  if (
    incomingLaps.length === existingLaps.length &&
    sumNumbers(incomingLaps) > sumNumbers(existingLaps)
  ) {
    return incomingLaps;
  }
  return existingLaps;
}

function mergeStatFields(existing, incoming) {
  return {
    totalMs: Math.max(existing.totalMs, incoming.totalMs),
    laps: mergeLaps(
      existing.laps ?? [],
      incoming.laps,
      existing.totalMs,
      incoming.totalMs
    ),
    tags: mergeTags(existing.tags ?? {}, incoming.tags),
  };
}

function validateAndNormalizeEntry(entry) {
  if (!isValidDateStr(entry.date)) {
    throw new Error(
      `Invalid date "${entry.date}" in importStatsBatch; expected YYYY-MM-DD`
    );
  }
  if (!Number.isFinite(entry.totalMs) || entry.totalMs < 0) {
    throw new Error(
      `Invalid totalMs for date ${entry.date}; expected a non-negative finite number`
    );
  }

  let normalizedLaps;
  if (entry.laps !== undefined) {
    for (const lap of entry.laps) {
      if (!Number.isFinite(lap) || lap < 0) {
        throw new Error(
          `Invalid lap duration for date ${entry.date}; expected non-negative finite numbers`
        );
      }
    }
    normalizedLaps = [...entry.laps];
  }

  let normalizedTags;
  if (entry.tags !== undefined) {
    normalizedTags = {};
    for (const [tag, duration] of Object.entries(entry.tags)) {
      if (!tag || !Number.isFinite(duration) || duration < 0) {
        throw new Error(
          `Invalid tag duration for date ${entry.date}; expected non-empty tag keys and non-negative finite durations`
        );
      }
      normalizedTags[tag] = duration;
    }
  }

  return {
    date: entry.date,
    totalMs: entry.totalMs,
    laps: normalizedLaps,
    tags: normalizedTags,
  };
}

async function findStatByUserAndDate(ctx, userId, date) {
  return await ctx.db
    .query("stats")
    .withIndex("by_user_date", (q) =>
      q.eq("userId", userId).eq("date", date)
    )
    .unique();
}

export const getTodayStat = query({
  args: { date: v.string() },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      return null;
    }

    return await findStatByUserAndDate(ctx, identity.subject, args.date);
  },
});

export const syncDailyTotal = mutation({
  args: {
    date: v.string(),
    totalMs: v.number(),
    laps: v.optional(v.array(v.number())),
    tags: v.optional(v.record(v.string(), v.number())),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new Error("Called syncDailyTotal without authentication present");
    }

    const existing = await findStatByUserAndDate(
      ctx,
      identity.subject,
      args.date
    );

    if (existing) {
      const nextLaps = args.laps ?? existing.laps ?? [];
      const nextTags = args.tags ?? existing.tags ?? {};
      const unchanged =
        existing.totalMs === args.totalMs &&
        areNumberArraysEqual(existing.laps ?? [], nextLaps) &&
        areNumberRecordsEqual(existing.tags ?? {}, nextTags);

      if (unchanged) {
        return null;
      }

      await ctx.db.patch(existing._id, {
        totalMs: args.totalMs,
        laps: nextLaps,
        tags: nextTags,
      });
      return null;
    }

    await ctx.db.insert("stats", {
      userId: identity.subject,
      date: args.date,
      totalMs: args.totalMs,
      laps: args.laps ?? [],
      tags: args.tags ?? {},
    });
    return null;
  },
});

export const getStats = query({
  args: {
    limit: v.optional(v.number()),
    sinceDate: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      return [];
    }

    if (args.sinceDate !== undefined && !isValidDateStr(args.sinceDate)) {
      throw new Error(
        `Invalid sinceDate "${args.sinceDate}"; expected YYYY-MM-DD`
      );
    }

    const limit = clampLimit(
      args.limit,
      DEFAULT_STATS_LIMIT,
      1,
      MAX_STATS_LIMIT
    );

    const sinceDate = args.sinceDate;
    const rows = await ctx.db
      .query("stats")
      .withIndex("by_user_date", (q) =>
        sinceDate !== undefined
          ? q.eq("userId", identity.subject).gte("date", sinceDate)
          : q.eq("userId", identity.subject)
      )
      .order("desc")
      .take(limit);

    return rows.map((row) => ({
      date: row.date,
      totalMs: row.totalMs,
      tags: row.tags ?? {},
    }));
  },
});

export const getStreakStats = query({
  args: { days: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      return [];
    }

    const limit = clampLimit(
      args.days,
      DEFAULT_STREAK_DAYS,
      1,
      MAX_STREAK_DAYS
    );

    const stats = await ctx.db
      .query("stats")
      .withIndex("by_user_date", (q) => q.eq("userId", identity.subject))
      .order("desc")
      .take(limit);

    return stats.map((s) => ({
      date: s.date,
      totalMs: s.totalMs,
    }));
  },
});

export const importStatsBatch = mutation({
  args: {
    entries: v.array(
      v.object({
        date: v.string(),
        totalMs: v.number(),
        laps: v.optional(v.array(v.number())),
        tags: v.optional(v.record(v.string(), v.number())),
      })
    ),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new Error("Called importStatsBatch without authentication present");
    }

    if (args.entries.length > MAX_IMPORT_BATCH_SIZE) {
      throw new Error(
        `importStatsBatch exceeds maximum batch size of ${MAX_IMPORT_BATCH_SIZE} entries`
      );
    }

    if (args.entries.length === 0) {
      return {
        inserted: 0,
        updated: 0,
        skipped: 0,
        total: 0,
      };
    }

    const byDate = new Map();
    for (const rawEntry of args.entries) {
      const normalized = validateAndNormalizeEntry(rawEntry);
      const prev = byDate.get(normalized.date);
      if (!prev) {
        byDate.set(normalized.date, normalized);
      } else {
        byDate.set(normalized.date, {
          date: normalized.date,
          ...mergeStatFields(prev, normalized),
        });
      }
    }

    const uniqueEntries = Array.from(byDate.values());
    const existingDocs = await Promise.all(
      uniqueEntries.map((entry) =>
        findStatByUserAndDate(ctx, identity.subject, entry.date)
      )
    );

    let inserted = 0;
    let updated = 0;
    let skipped = 0;
    const writeOps = [];

    for (let i = 0; i < uniqueEntries.length; i += 1) {
      const entry = uniqueEntries[i];
      const existing = existingDocs[i];

      if (!existing) {
        inserted += 1;
        writeOps.push(
          ctx.db.insert("stats", {
            userId: identity.subject,
            date: entry.date,
            totalMs: entry.totalMs,
            laps: entry.laps ?? [],
            tags: entry.tags ?? {},
          })
        );
        continue;
      }

      const merged = mergeStatFields(existing, entry);
      const existingLaps = existing.laps ?? [];
      const existingTags = existing.tags ?? {};
      const unchanged =
        merged.totalMs === existing.totalMs &&
        areNumberArraysEqual(existingLaps, merged.laps) &&
        areNumberRecordsEqual(existingTags, merged.tags);

      if (unchanged) {
        skipped += 1;
        continue;
      }

      updated += 1;
      writeOps.push(
        ctx.db.patch(existing._id, {
          totalMs: merged.totalMs,
          laps: merged.laps,
          tags: merged.tags,
        })
      );
    }

    await Promise.all(writeOps);

    return {
      inserted,
      updated,
      skipped,
      total: uniqueEntries.length,
    };
  },
});
