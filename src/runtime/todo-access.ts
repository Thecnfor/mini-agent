import type { SessionState } from '../session/types.js';
import type { SessionTodoAccess } from '../tools/types.js';
import type { TodoItem } from '../types/messages.js';

export function createSessionTodoAccess(state: SessionState): {
  access: SessionTodoAccess;
  consumeMutated: () => boolean;
} {
  let mutated = false;
  const snapshot = () => state.todos.map((item) => ({ ...item }));

  const access: SessionTodoAccess = {
    list() {
      return snapshot();
    },
    add(title: string) {
      const item: TodoItem = {
        id: `t${state.nextTodoSeq}`,
        title: title.trim(),
        status: 'open',
        createdAt: new Date().toISOString(),
      };
      state.nextTodoSeq += 1;
      state.todos.push(item);
      mutated = true;
      return { item: { ...item }, snapshot: snapshot() };
    },
    complete(id: string) {
      const found = state.todos.find((t) => t.id === id);
      if (!found) {
        return { snapshot: snapshot() };
      }
      if (found.status !== 'done') {
        found.status = 'done';
        found.completedAt = new Date().toISOString();
        mutated = true;
      }
      return { item: { ...found }, snapshot: snapshot() };
    },
    toggle(id: string) {
      const found = state.todos.find((t) => t.id === id);
      if (!found) {
        return { snapshot: snapshot() };
      }
      if (found.status === 'open') {
        found.status = 'done';
        found.completedAt = new Date().toISOString();
      } else {
        found.status = 'open';
        delete found.completedAt;
      }
      mutated = true;
      return { item: { ...found }, snapshot: snapshot() };
    },
    remove(id: string) {
      const idx = state.todos.findIndex((t) => t.id === id);
      if (idx === -1) {
        return { removed: false, snapshot: snapshot() };
      }
      state.todos.splice(idx, 1);
      mutated = true;
      return { removed: true, snapshot: snapshot() };
    },
  };

  return {
    access,
    consumeMutated: () => {
      const value = mutated;
      mutated = false;
      return value;
    },
  };
}
