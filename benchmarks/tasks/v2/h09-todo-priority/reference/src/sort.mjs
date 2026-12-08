const RANK = { high: 0, normal: 1, low: 2 };

export const sortTasks = (tasks) => [...tasks].sort((a, b) => RANK[a.priority ?? "normal"] - RANK[b.priority ?? "normal"] || a.id - b.id);
