/** The live queries of stress.ts. The tab runs the text, and the test works out the same rows from the server's data. */

export type Task = { id: string; title: string; status: string; project: string; person: string };
export type Run = { id: string; task: string; status: string; progress: number };
export type Model = { tasks: Map<string, Task>; runs: Map<string, Run> };

export type Spec = { name: keyof typeof QUERIES; id: string };

type Query = {
  text: string;
  key?: string;
  /** Null when what is read is not in the text. */
  deps?: null;
  expect: (model: Model, id: string) => Record<string, unknown>[];
};

const byStatus = (tasks: Task[]): Record<string, unknown>[] => {
  const counts = new Map<string, number>();
  tasks.forEach((t) => counts.set(t.status, (counts.get(t.status) ?? 0) + 1));

  return [...counts].map(([status, n]) => ({ status, n }));
};

const all = (model: Model, keep: (task: Task) => boolean): Task[] =>
  [...model.tasks.values()].filter(keep);

export const QUERIES = {
  board: {
    text: 'MATCH (t:Task)-[:IN_PROJ]->(p:Proj {id: $id}) RETURN t.id AS id, t.title AS title, t.status AS status',
    key: 'id',
    expect: (model, id) =>
      all(model, (t) => t.project === id).map((t) => ({
        id: t.id,
        title: t.title,
        status: t.status,
      })),
  },
  counts: {
    text: 'MATCH (t:Task)-[:IN_PROJ]->(p:Proj {id: $id}) RETURN t.status AS status, count(*) AS n GROUP BY t.status',
    expect: (model, id) => byStatus(all(model, (t) => t.project === id)),
  },
  mine: {
    text: "MATCH (t:Task)-[:ASSIGNED]->(u:Person {id: $id}) WHERE t.status <> 'done' RETURN t.id AS id, t.title AS title",
    key: 'id',
    expect: (model, id) =>
      all(model, (t) => t.person === id && t.status !== 'done').map((t) => ({
        id: t.id,
        title: t.title,
      })),
  },
  task: {
    text: 'MATCH (t:Task {id: $id}) OPTIONAL MATCH (t)-[:IN_PROJ]->(p:Proj) RETURN t.id AS id, t.title AS title, t.status AS status, p.id AS `project`',
    expect: (model, id) =>
      all(model, (t) => t.id === id).map((t) => ({
        id: t.id,
        title: t.title,
        status: t.status,
        project: t.project,
      })),
  },
  runs: {
    text: 'MATCH (r:Run)-[:`OF`]->(t:Task {id: $id}) RETURN r.id AS id, r.status AS status, r.progress AS progress',
    key: 'id',
    expect: (model, id) =>
      [...model.runs.values()]
        .filter((r) => r.task === id)
        .map((r) => ({ id: r.id, status: r.status, progress: r.progress })),
  },
  busy: {
    text: "MATCH (t:Task)-[:IN_PROJ]->(p:Proj {id: $id}) WHERE EXISTS { (r:Run {status: 'running'})-[:`OF`]->(t) } RETURN t.id AS id",
    expect: (model, id) => {
      const running = new Set(
        [...model.runs.values()].filter((r) => r.status === 'running').map((r) => r.task),
      );

      return all(model, (t) => t.project === id && running.has(t.id)).map((t) => ({ id: t.id }));
    },
  },
  dashboard: {
    text: 'MATCH (t:Task) RETURN t.status AS status, count(*) AS n GROUP BY t.status',
    expect: (model) => byStatus([...model.tasks.values()]),
  },
  latest: {
    text: "MATCH (r:Run) WHERE r.status = 'running' RETURN r.id AS id, r.progress AS progress ORDER BY r.id DESC LIMIT 20",
    key: 'id',
    expect: (model) =>
      [...model.runs.values()]
        .filter((r) => r.status === 'running')
        .sort((a, b) => (a.id < b.id ? 1 : -1))
        .slice(0, 20)
        .map((r) => ({ id: r.id, progress: r.progress })),
  },
} satisfies Record<string, Query>;

/** Rows as a set, in a form that can be compared. */
export const asSet = (rows: readonly Record<string, unknown>[]): string[] =>
  rows
    .map((row) => JSON.stringify(Object.entries(row).sort(([a], [b]) => (a < b ? -1 : 1))))
    .sort();
