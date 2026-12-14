'use strict';

/**
 * Versioned course knowledge map.
 *
 * A point id is stable for the life of an episode. Merge keeps the old id as an
 * alias; split creates a new id with a parent link. Cache invalidation is based
 * on a point's local dependency hash, never on the global map version.
 */

const { createHash } = require('node:crypto');

function stableClone(value) {
  return JSON.parse(JSON.stringify(value));
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

function hashValue(value) {
  return createHash('sha256').update(canonical(value)).digest('hex');
}

function normalizeText(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} must be a non-empty string`);
  return value.replace(/\s+/g, ' ').trim();
}

function normalizeObjectives(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('objectives must be an array');
  return [...new Set(value.map((item) => String(item || '').trim()).filter(Boolean))];
}

function normalizeExamples(value, indexLabel = 'examples') {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${indexLabel} must be an array`);
  return value.map((item, index) => {
    if (typeof item === 'string') return { title: normalizeText(item, `${indexLabel}[${index}]`) };
    if (!item || typeof item !== 'object') throw new Error(`${indexLabel}[${index}] must be an object or string`);
    return {
      title: normalizeText(item.title, `${indexLabel}[${index}].title`),
      ...(item.prompt ? { prompt: String(item.prompt) } : {}),
      ...(item.evidenceIds ? { evidenceIds: [...new Set(item.evidenceIds.map(String))] } : {}),
    };
  });
}

class KnowledgeMap {
  constructor(snapshot = null) {
    const base = snapshot || {};
    this.episodeId = normalizeText(base.episodeId, 'episodeId');
    this.title = String(base.title || '').trim();
    this.noteType = ['knowledge', 'record', 'mixed'].includes(base.noteType) ? base.noteType : 'knowledge';
    this.status = base.status === 'final' ? 'final' : 'provisional';
    this.version = Number.isSafeInteger(base.version) && base.version >= 0 ? base.version : 0;
    this.nextPointSeq = Number.isSafeInteger(base.nextPointSeq) && base.nextPointSeq > 0 ? base.nextPointSeq : 1;
    this.nextExampleSeq = Number.isSafeInteger(base.nextExampleSeq) && base.nextExampleSeq > 0 ? base.nextExampleSeq : 1;
    this.points = Array.isArray(base.points) ? stableClone(base.points) : [];
    this.examples = Array.isArray(base.examples) ? stableClone(base.examples) : [];
    this.aliases = base.aliases && typeof base.aliases === 'object' ? { ...base.aliases } : {};
    this.log = Array.isArray(base.log) ? stableClone(base.log) : [];
    this.mustHaves = Array.isArray(base.mustHaves) ? stableClone(base.mustHaves) : [];
  }

  static create({ episodeId, title = '', noteType = 'knowledge' }) {
    return new KnowledgeMap({ episodeId, title, noteType });
  }

  static fromSnapshot(snapshot) {
    return new KnowledgeMap(snapshot);
  }

  toSnapshot() {
    return stableClone({
      episodeId: this.episodeId,
      title: this.title,
      noteType: this.noteType,
      status: this.status,
      version: this.version,
      nextPointSeq: this.nextPointSeq,
      nextExampleSeq: this.nextExampleSeq,
      points: this.points,
      examples: this.examples,
      aliases: this.aliases,
      log: this.log,
      mustHaves: this.mustHaves,
    });
  }

  resolvePointId(id) {
    let current = String(id || '');
    const seen = new Set();
    while (this.aliases[current] && !seen.has(current)) {
      seen.add(current);
      current = this.aliases[current];
    }
    return current;
  }

  getPoint(id) {
    const resolved = this.resolvePointId(id);
    return this.points.find((point) => point.id === resolved) || null;
  }

  activePoints() {
    return this.points.filter((point) => point.status !== 'merged' && point.status !== 'split').sort((a, b) => a.order - b.order);
  }

  examplesForPoint(id) {
    const resolved = this.resolvePointId(id);
    return this.examples.filter((example) => example.pointId === resolved).sort((a, b) => a.order - b.order);
  }

  _record(op, detail) {
    this.version += 1;
    this.log.push({ op, version: this.version, ...detail });
    return this.version;
  }

  addPoint({ title, objectives = [], category = '', examples = [], order = null } = {}) {
    const cleanTitle = normalizeText(title, 'point.title');
    if (this.activePoints().some((point) => point.title === cleanTitle)) throw new Error(`duplicate point title: ${cleanTitle}`);
    const id = `kp-${this.nextPointSeq}`;
    this.nextPointSeq += 1;
    const lastOrder = this.points.reduce((max, point) => Math.max(max, Number(point.order) || 0), 0);
    const point = {
      id,
      title: cleanTitle,
      category: String(category || '').trim(),
      objectives: normalizeObjectives(objectives),
      order: Number.isFinite(order) ? order : lastOrder + 1,
      status: 'active',
      parentId: null,
      exampleIds: [],
    };
    const pointExamples = normalizeExamples(examples);
    this.points.push(point);
    for (const example of pointExamples) this._addExample(id, example);
    this._record('add', { pointId: id, title: cleanTitle });
    return stableClone(point);
  }

  _addExample(pointId, example) {
    const id = `ex-${this.nextExampleSeq}`;
    this.nextExampleSeq += 1;
    const order = this.examples.filter((item) => item.pointId === pointId).length + 1;
    const record = { id, pointId, title: example.title, order, ...(example.prompt ? { prompt: example.prompt } : {}), ...(example.evidenceIds ? { evidenceIds: [...example.evidenceIds] } : {}) };
    this.examples.push(record);
    const point = this.points.find((item) => item.id === pointId);
    if (point) point.exampleIds.push(id);
    return record;
  }

  addExample(pointId, example) {
    const resolved = this.resolvePointId(pointId);
    if (!this.getPoint(resolved) || this.getPoint(resolved).status !== 'active') throw new Error(`unknown point: ${pointId}`);
    const record = this._addExample(resolved, normalizeExamples([example])[0]);
    this._record('add-example', { pointId: resolved, exampleId: record.id });
    return stableClone(record);
  }

  renamePoint(id, title) {
    const point = this.getPoint(id);
    if (!point || point.status !== 'active') throw new Error(`unknown point: ${id}`);
    const cleanTitle = normalizeText(title, 'point.title');
    if (this.activePoints().some((item) => item.id !== point.id && item.title === cleanTitle)) throw new Error(`duplicate point title: ${cleanTitle}`);
    const before = point.title;
    point.title = cleanTitle;
    this._record('rename', { pointId: point.id, before, after: cleanTitle });
    return stableClone(point);
  }

  movePoint(id, order) {
    const point = this.getPoint(id);
    if (!point || point.status !== 'active') throw new Error(`unknown point: ${id}`);
    if (!Number.isFinite(order)) throw new Error('order must be a finite number');
    point.order = order;
    this._record('move', { pointId: point.id, order });
    return stableClone(point);
  }

  mergePoints(sourceId, targetId) {
    const source = this.getPoint(sourceId);
    const target = this.getPoint(targetId);
    if (!source || !target || source.status !== 'active' || target.status !== 'active') throw new Error('merge requires two active points');
    if (source.id === target.id) throw new Error('cannot merge a point into itself');
    target.objectives = [...new Set([...target.objectives, ...source.objectives])];
    for (const example of this.examples.filter((item) => item.pointId === source.id)) example.pointId = target.id;
    target.exampleIds = [...new Set([...target.exampleIds, ...source.exampleIds])];
    source.status = 'merged';
    source.mergedInto = target.id;
    this.aliases[source.id] = target.id;
    this._record('merge', { sourceId: source.id, targetId: target.id });
    return stableClone(target);
  }

  splitPoint(sourceId, { title, objectives = [], exampleIds = [] } = {}) {
    const source = this.getPoint(sourceId);
    if (!source || source.status !== 'active') throw new Error(`unknown point: ${sourceId}`);
    const newPoint = this.addPoint({ title, category: source.category, objectives, order: source.order + 0.5 });
    const wantedExamples = new Set(exampleIds);
    for (const exampleId of wantedExamples) {
      const example = this.examples.find((item) => item.id === exampleId && item.pointId === source.id);
      if (example) {
        example.pointId = newPoint.id;
        source.exampleIds = source.exampleIds.filter((id) => id !== exampleId);
        const target = this.points.find((point) => point.id === newPoint.id);
        target.exampleIds.push(exampleId);
      }
    }
    const keep = new Set(objectives);
    source.objectives = source.objectives.filter((item) => !keep.has(item));
    const target = this.points.find((point) => point.id === newPoint.id);
    target.objectives = [...new Set([...target.objectives, ...objectives])];
    target.parentId = source.id;
    this.points.find((point) => point.id === newPoint.id).parentId = source.id;
    this._record('split', { sourceId: source.id, newPointId: newPoint.id, exampleIds: [...wantedExamples] });
    return stableClone(this.points.find((point) => point.id === newPoint.id));
  }

  /** Freeze the map after transcript reconciliation. Later edits create a new version. */
  finalize() {
    if (this.status === 'final') return this.version;
    this.status = 'final';
    return this._record('finalize', {});
  }

  setMustHaves(items) {
    this.mustHaves = stableClone(Array.isArray(items) ? items : []);
    return this._record('must-haves', { count: this.mustHaves.length });
  }

  localDependencies(pointId) {
    const point = this.getPoint(pointId);
    if (!point || point.status !== 'active') throw new Error(`unknown active point: ${pointId}`);
    return {
      pointId: point.id,
      title: point.title,
      category: point.category,
      objectives: [...point.objectives],
      examples: this.examplesForPoint(point.id).map((example) => ({
        id: example.id,
        title: example.title,
        order: example.order,
        ...(example.prompt ? { prompt: example.prompt } : {}),
        ...(Array.isArray(example.evidenceIds) && example.evidenceIds.length ? { evidenceIds: [...example.evidenceIds].sort() } : {}),
      })),
    };
  }

  localDependencyHash(pointId) {
    return hashValue(this.localDependencies(pointId));
  }
}

module.exports = { KnowledgeMap, hashValue, canonical };
