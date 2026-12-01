'use strict';
const { createHash } = require('node:crypto');

const digest = (text) => createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');

class NoteLedger {
  constructor(load, save) {
    this.load = load;
    this.save = save;
    this.tail = Promise.resolve();
  }

  run(operation) {
    const task = this.tail.then(async () => {
      const data = await this.load();
      if (data.version !== 1 || !data.notes || typeof data.notes !== 'object') throw new Error('笔记账本版本或格式无效');
      return operation(data, () => this.save(data));
    });
    this.tail = task.catch(() => {});
    return task;
  }

  async commit(path, read, update, prepare, signal) {
    return this.run(async (data, save) => {
      const key = typeof path === 'function' ? path() : path;
      const note = data.notes[key] ??= { segments: {}, blocks: [] };
      const raw = await read();
      const before = digest(raw);
      const pending = note.pending;
      if (pending && before === pending.after) {
        this.confirm(note, pending);
        await save();
      } else if (pending) {
        if (before !== pending.before) throw new Error('笔记在上次写入中断后已改变，请复核');
        delete note.pending;
        await save();
      }
      const operation = prepare(raw, note);
      if (!operation) return false;
      const { text, segments = [], blocks = [] } = operation;
      const after = digest(text);
      signal?.throwIfAborted();
      note.pending = { before, after, segments, blocks };
      await save();
      await update(raw, text, signal);
      this.confirm(note, note.pending);
      await save();
      return true;
    });
  }

  confirm(note, pending) {
    for (const segment of pending.segments) note.segments[segment] = true;
    note.blocks = [...new Set([...note.blocks, ...pending.blocks])];
    delete note.pending;
  }

  rename(oldPath, newPath) {
    return this.run(async (data, save) => {
      if (!Object.hasOwn(data.notes, oldPath)) return;
      if (Object.hasOwn(data.notes, newPath)) throw new Error('笔记账本改名目标已存在');
      data.notes[newPath] = data.notes[oldPath];
      delete data.notes[oldPath];
      await save();
    });
  }
}

module.exports = { NoteLedger, digest };
