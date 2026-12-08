/* In-memory stand-in for the Prisma client, covering the parts of the API this
 * app uses. Tests run against it so they never touch a real database. */

type Row = Record<string, unknown>;
type Where = Record<string, unknown>;

const UNIQUE: Record<string, string[][]> = {
  clinic: [["code"]],
  order: [["shopifyId"]],
  invoice: [["number"]],
  notification: [["idempotencyKey"]],
  schemeRules: [["version"]],
  schemeRulesAcceptance: [["dedupeKey"]],
  adminUser: [["email"]],
};

const DEFAULTS: Record<string, () => Row> = {
  clinic: () => ({ status: "new", tag: "clinic", joined: new Date() }),
  order: () => ({ status: "pending", items: 1, commission: 0, commissionPct: 0 }),
  commission: () => ({ status: "payable", vat: 0 }),
  commissionRule: () => ({ active: true, priority: 0 }),
  commissionRate: () => ({ status: "final", scope: "all" }),
  notification: () => ({ status: "pending", attempts: 0 }),
  invoice: () => ({ status: "draft" }),
};

let counter = 0;
const objectId = () => (++counter).toString(16).padStart(24, "0");

const isPlainObject = (v: unknown): v is Row =>
  !!v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date);

const norm = (v: unknown) => (v instanceof Date ? v.getTime() : v);
const same = (a: unknown, b: unknown) => {
  if (a instanceof Date || b instanceof Date) return norm(a) === norm(b);
  if (isPlainObject(a) || isPlainObject(b) || Array.isArray(a)) {
    return JSON.stringify(a) === JSON.stringify(b);
  }
  return (a ?? null) === (b ?? null);
};

function matchField(value: unknown, cond: unknown): boolean {
  if (cond === null) return value === null || value === undefined;
  if (!isPlainObject(cond)) return same(value, cond);
  const ops = Object.keys(cond);
  const isOperator = ops.every((k) =>
    ["equals", "in", "notIn", "not", "lt", "lte", "gt", "gte", "contains", "startsWith", "endsWith", "mode", "isSet"].includes(k),
  );
  if (!isOperator) return same(value, cond); // composite value
  const insensitive = cond.mode === "insensitive";
  const str = (v: unknown) => (insensitive ? String(v).toLowerCase() : String(v));
  return ops.every((op) => {
    const arg = cond[op];
    switch (op) {
      case "equals":
        return matchField(value, arg);
      case "in":
        return (arg as unknown[]).some((a) => same(value, a));
      case "notIn":
        return !(arg as unknown[]).some((a) => same(value, a));
      case "not":
        return !matchField(value, arg);
      case "lt":
        return value != null && (norm(value) as number) < (norm(arg) as number);
      case "lte":
        return value != null && (norm(value) as number) <= (norm(arg) as number);
      case "gt":
        return value != null && (norm(value) as number) > (norm(arg) as number);
      case "gte":
        return value != null && (norm(value) as number) >= (norm(arg) as number);
      case "contains":
        return value != null && str(value).includes(str(arg));
      case "startsWith":
        return value != null && str(value).startsWith(str(arg));
      case "endsWith":
        return value != null && str(value).endsWith(str(arg));
      case "isSet":
        return (value !== undefined) === arg;
      case "mode":
        return true;
      default:
        return false;
    }
  });
}

export function matches(row: Row, where: Where = {}): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (cond === undefined) return true;
    if (key === "AND") return (Array.isArray(cond) ? cond : [cond]).every((w) => matches(row, w as Where));
    if (key === "OR") return (cond as Where[]).some((w) => matches(row, w));
    if (key === "NOT") return !(Array.isArray(cond) ? cond : [cond]).some((w) => matches(row, w as Where));
    return matchField(row[key], cond);
  });
}

function applyData(row: Row, data: Row) {
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) continue;
    if (isPlainObject(value) && "unset" in value) {
      if (value.unset) delete row[key];
    } else if (isPlainObject(value) && "increment" in value) {
      row[key] = ((row[key] as number) ?? 0) + (value.increment as number);
    } else if (isPlainObject(value) && "set" in value && Object.keys(value).length === 1) {
      row[key] = value.set;
    } else {
      row[key] = isPlainObject(value) ? { ...value } : value;
    }
  }
}

function sortRows(rows: Row[], orderBy: unknown): Row[] {
  const specs = (Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : []) as Row[];
  return [...rows].sort((a, b) => {
    for (const spec of specs) {
      const [key, dir] = Object.entries(spec)[0];
      const av = norm(a[key]) as number | string | null;
      const bv = norm(b[key]) as number | string | null;
      if (av === bv) continue;
      if (av == null) return 1;
      if (bv == null) return -1;
      const cmp = av < bv ? -1 : 1;
      return dir === "desc" ? -cmp : cmp;
    }
    return 0;
  });
}

export class PrismaError extends Error {
  constructor(public code: string, message = code) {
    super(message);
  }
}

export interface FakePrisma {
  [model: string]: any;
  $data: Record<string, Row[]>;
  $reset(): void;
  $transaction<T>(arg: ((tx: FakePrisma) => Promise<T>) | Promise<unknown>[]): Promise<T | unknown[]>;
}

export function createFakePrisma(): FakePrisma {
  const data: Record<string, Row[]> = {};
  const table = (model: string) => (data[model] ??= []);
  const clone = (r: Row) => JSON.parse(JSON.stringify(r), (_k, v) =>
    typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v) ? new Date(v) : v,
  );
  const out = (model: string, row: Row | undefined, args: Row = {}) => {
    if (!row) return null;
    const copy: Row = { ...row };
    const include = args.include as Row | undefined;
    if (include?.clinic) {
      const clinic = table("clinic").find((c) => c.id === row.clinicId);
      copy.clinic = clinic ? { ...clinic } : null;
    }
    if (include?.clinicRates) copy.clinicRates = [];
    return copy;
  };

  const checkUnique = (model: string, row: Row, selfId?: unknown) => {
    for (const fields of UNIQUE[model] ?? []) {
      if (fields.some((f) => row[f] === undefined || row[f] === null)) continue;
      const clash = table(model).some(
        (other) => other.id !== selfId && fields.every((f) => same(other[f], row[f])),
      );
      if (clash) throw new PrismaError("P2002", `Unique constraint failed on ${model}.${fields.join(",")}`);
    }
  };

  const delegate = (model: string) => ({
    findMany: async (args: Row = {}) => {
      let rows = sortRows(table(model).filter((r) => matches(r, args.where as Where)), args.orderBy);
      if (args.cursor) {
        const i = rows.findIndex((r) => matches(r, args.cursor as Where));
        rows = i >= 0 ? rows.slice(i) : [];
      }
      if (args.skip) rows = rows.slice(args.skip as number);
      if (args.take !== undefined) rows = rows.slice(0, args.take as number);
      return rows.map((r) => out(model, r, args));
    },
    findFirst: async (args: Row = {}) => {
      const rows = sortRows(table(model).filter((r) => matches(r, args.where as Where)), args.orderBy);
      return out(model, rows[0], args);
    },
    findUnique: async (args: Row) => out(model, table(model).find((r) => matches(r, args.where as Where)), args),
    count: async (args: Row = {}) => table(model).filter((r) => matches(r, args.where as Where)).length,
    create: async (args: Row) => {
      const row: Row = { id: objectId(), createdAt: new Date(), updatedAt: new Date(), ...(DEFAULTS[model]?.() ?? {}) };
      applyData(row, args.data as Row);
      checkUnique(model, row);
      table(model).push(row);
      return out(model, row, args);
    },
    update: async (args: Row) => {
      const row = table(model).find((r) => matches(r, args.where as Where));
      if (!row) throw new PrismaError("P2025", `No ${model} record found for update`);
      const next = { ...row };
      applyData(next, args.data as Row);
      next.updatedAt = new Date();
      checkUnique(model, next, row.id);
      Object.assign(row, next);
      for (const k of Object.keys(row)) if (!(k in next)) delete row[k];
      return out(model, row, args);
    },
    updateMany: async (args: Row) => {
      const rows = table(model).filter((r) => matches(r, args.where as Where));
      for (const r of rows) {
        applyData(r, args.data as Row);
        r.updatedAt = new Date();
      }
      return { count: rows.length };
    },
    upsert: async (args: Row) => {
      const row = table(model).find((r) => matches(r, args.where as Where));
      if (row) return delegate(model).update({ where: { id: row.id }, data: args.update, include: args.include });
      return delegate(model).create({ data: args.create, include: args.include });
    },
    delete: async (args: Row) => {
      const i = table(model).findIndex((r) => matches(r, args.where as Where));
      if (i < 0) throw new PrismaError("P2025", `No ${model} record found for delete`);
      return table(model).splice(i, 1)[0];
    },
    deleteMany: async (args: Row = {}) => {
      const keep = table(model).filter((r) => !matches(r, args.where as Where));
      const count = table(model).length - keep.length;
      data[model] = keep;
      return { count };
    },
  });

  const client: FakePrisma = new Proxy(
    {
      $data: data,
      $reset() {
        for (const key of Object.keys(data)) delete data[key];
      },
      // Rolls everything back if the callback throws, like a real transaction.
      async $transaction(arg: unknown) {
        if (Array.isArray(arg)) return Promise.all(arg);
        const snapshot = Object.fromEntries(Object.entries(data).map(([k, rows]) => [k, rows.map(clone)]));
        try {
          return await (arg as (tx: FakePrisma) => Promise<unknown>)(client);
        } catch (error) {
          for (const key of Object.keys(data)) delete data[key];
          Object.assign(data, snapshot);
          throw error;
        }
      },
      async $runCommandRaw() {
        return { ok: 1 };
      },
    } as unknown as FakePrisma,
    {
      get(target, prop: string) {
        if (prop in target) return (target as Record<string, unknown>)[prop];
        if (typeof prop === "string" && !prop.startsWith("$") && prop !== "then") {
          return ((target as Record<string, unknown>)[prop] = delegate(prop));
        }
        return undefined;
      },
    },
  );
  return client;
}
