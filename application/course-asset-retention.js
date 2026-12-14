'use strict';

/**
 * This module finalizes files owned by one completed course.
 *
 * Jobs and Vault links identify committed visual assets, while AssetStore lists and removes files under the course directory.
 * Cleanup removes unreferenced evidence and temporary files. Retain mode keeps course files and upserts a managed visual index.
 *
 * Deletion is limited to the AssetStore course directory. Any asset referenced by a committed visual record or Vault note is retained.
 */

const path = require('node:path').posix;
const { JOB_STATUS } = require('../contracts');

const RETENTION_POLICY = Object.freeze({
  CLEANUP: 'cleanup',
  RETAIN_INDEX: 'retain-index',
});

const INDEX_START = '<!-- video-margin:course-attachments:start -->';
const INDEX_END = '<!-- video-margin:course-attachments:end -->';

function normalizeVaultPath(value) {
  const raw = String(value || '').replace(/\\/g, '/').replace(/^\/+/, '');
  return raw ? path.normalize(raw) : '';
}

function collectReferencedAssetPaths({ resolvedLinks = {}, markdown = '', markdownPath = '', assetDirectory = 'Video Notes/_assets' } = {}) {
  const root = `${normalizeVaultPath(assetDirectory)}/`;
  const references = new Set();
  const add = (value, sourcePath = '') => {
    let target = normalizeVaultPath(value);
    if (!target) return;
    if (sourcePath && (target.startsWith('../') || target.startsWith('./'))) {
      target = normalizeVaultPath(path.join(path.dirname(normalizeVaultPath(sourcePath)), target));
    }
    if (target.startsWith(root)) references.add(target);
  };

  for (const destinations of Object.values(resolvedLinks || {})) {
    for (const destination of Object.keys(destinations || {})) add(destination);
  }

  const body = String(markdown || '');
  for (const match of body.matchAll(/!\[\[([^\]]+)\]\]/g)) {
    const target = match[1].split('|')[0].split('#')[0].trim();
    add(target, markdownPath);
  }
  for (const match of body.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)) {
    const target = match[1].trim().replace(/^<|>$/g, '').split(/[?#]/)[0];
    add(target, markdownPath);
  }
  return references;
}

function committedVisuals(jobs, targetPath) {
  const seen = new Set();
  const visuals = [];
  for (const job of Array.isArray(jobs) ? jobs : []) {
    if (job?.status !== JOB_STATUS.COMMITTED || job.targetPath !== targetPath) continue;
    const assets = job.draft?.visualAssets ?? job.result?.visualAssets ?? [];
    for (const asset of Array.isArray(assets) ? assets : []) {
      const assetPath = normalizeVaultPath(asset?.path);
      if (!assetPath || seen.has(assetPath)) continue;
      seen.add(assetPath);
      visuals.push({
        ...asset,
        path: assetPath,
        atMs: Number.isSafeInteger(asset.atMs) ? asset.atMs : null,
        videoUrl: job.media?.url || job.media?.videoUrl || job.media?.pageUrl || '',
      });
    }
  }
  return visuals;
}

function recoverableJobAssetPaths(jobs, courseAssetKeys) {
  const keys = new Set(courseAssetKeys);
  const paths = new Set();
  for (const job of Array.isArray(jobs) ? jobs : []) {
    if (!keys.has(job?.courseAssetKey) || job.status === JOB_STATUS.COMMITTED || job.status === JOB_STATUS.CANCELLED) continue;
    const bundle = job.evidence?.bundle;
    for (const frame of bundle?.frames || []) {
      if (frame?.path) paths.add(normalizeVaultPath(frame.path));
    }
    if (bundle?.audioPath) paths.add(normalizeVaultPath(bundle.audioPath));
    for (const segment of bundle?.audioSegments || []) {
      if (segment?.audioPath) paths.add(normalizeVaultPath(segment.audioPath));
    }
    for (const asset of job.draft?.visualAssets || job.result?.visualAssets || []) {
      if (asset?.path) paths.add(normalizeVaultPath(asset.path));
    }
  }
  return paths;
}

function assetReferences(referencedPaths) {
  const references = new Set([...referencedPaths].map(normalizeVaultPath).filter(Boolean));
  return references;
}

function validateAssetMetadata(assetStore, asset, courseAssetKey) {
  const expectedPrefix = `${assetStore.baseDir}/${courseAssetKey}/`;
  return asset?.path
    && String(asset.path).startsWith(expectedPrefix)
    && !String(asset.path).slice(expectedPrefix.length).split('/').some((part) => !part || part === '.' || part === '..');
}

function formatTime(atMs) {
  if (!Number.isSafeInteger(atMs) || atMs < 0) return '';
  const seconds = Math.floor(atMs / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function safeLine(value) {
  return String(value || '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function safeWebUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : '';
  } catch {
    return '';
  }
}

function isGeneratedCourseAsset(assetPath) {
  const filename = path.basename(String(assetPath || ''));
  return /^sha256-[a-f0-9]{16}\.(?:png|jpe?g|webp)$/i.test(filename)
    || /^audio-\d+-\d+(?:-[a-f0-9]{64})?\.(?:wav|ogg|webm)$/i.test(filename);
}

function buildAttachmentSection(courseTitle, visuals) {
  const lines = [INDEX_START, `# ${safeLine(courseTitle) || '课程'}的附件`, ''];
  for (const asset of visuals) {
    const title = safeLine(asset.relatedTopic || asset.alt || '课程图片');
    lines.push(`## ${title}`);
    lines.push(`![[${asset.path}]]`);
    if (asset.atMs !== null) lines.push(`- 时间点：${formatTime(asset.atMs)}`);
    const provenance = asset.provenance || {};
    const pageUrl = safeWebUrl(provenance.pageUrl || asset.videoUrl);
    if (pageUrl) lines.push(`- 来源：<${pageUrl}>`);
    if (provenance.author) lines.push(`- 作者：${safeLine(provenance.author)}`);
    const license = asset.license || {};
    if (license.status) lines.push(`- 许可：${safeLine(license.status)}${license.note ? `，${safeLine(license.note)}` : ''}`);
    const licenseUrl = safeWebUrl(license.licenseUrl);
    if (licenseUrl) lines.push(`- 许可说明：<${licenseUrl}>`);
    lines.push('');
  }
  lines.push(INDEX_END);
  return lines.join('\n');
}

function mergeManagedSection(existing, section) {
  const source = String(existing || '');
  const start = source.indexOf(INDEX_START);
  const end = source.indexOf(INDEX_END);
  if (start >= 0 && end >= start) {
    const endExclusive = end + INDEX_END.length;
    return `${source.slice(0, start)}${section}${source.slice(endExclusive)}`;
  }
  if (!source) return `${section}\n`;
  const separator = source.endsWith('\n\n') ? '' : source.endsWith('\n') ? '\n' : '\n\n';
  return `${source}${separator}${section}\n`;
}

/**
 * Remove only the plugin-owned marker block from an attachment index note.
 *
 * User prose outside the markers must survive. The caller decides whether an empty
 * remainder deletes the file; this helper never performs I/O.
 */
function stripManagedSection(existing) {
  const source = String(existing || '');
  const start = source.indexOf(INDEX_START);
  const end = source.indexOf(INDEX_END);
  if (start < 0 || end < start) return { managed: false, text: source, hasUserContent: Boolean(source.trim()) };
  const remaining = `${source.slice(0, start)}${source.slice(end + INDEX_END.length)}`
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return {
    managed: true,
    text: remaining ? `${remaining}\n` : '',
    hasUserContent: Boolean(remaining),
  };
}

function attachmentNotePath(targetPath) {
  const directory = path.dirname(normalizeVaultPath(targetPath));
  const basename = path.basename(normalizeVaultPath(targetPath), '.md');
  return path.join(directory === '.' ? '' : directory, `${basename}的附件.md`);
}

/**
 * @returns {{policy:string, removed:string[], failed:Array, retained:string[], attachmentPath:string|null}}
 */
async function finalizeCourseAssets({
  policy = RETENTION_POLICY.CLEANUP,
  courseAssetKey,
  courseAssetKeys = null,
  targetPath,
  courseTitle,
  jobs,
  allJobs = jobs,
  referencedPaths = [],
  assetStore,
  upsertAttachmentNote = null,
  removeAttachmentNote = null,
} = {}) {
  const selectedPolicy = policy === RETENTION_POLICY.RETAIN_INDEX
    ? RETENTION_POLICY.RETAIN_INDEX
    : RETENTION_POLICY.CLEANUP;
  const keys = [...new Set((Array.isArray(courseAssetKeys) ? courseAssetKeys : [courseAssetKey])
    .map((key) => String(key || '').trim()).filter(Boolean))];
  if (!keys.length || !targetPath || !assetStore) {
    throw new Error('课程附件收尾缺少课程身份、目标笔记或附件存储');
  }

  const assetsByCourse = await Promise.all(keys.map(async (key) => ({
    courseAssetKey: key,
    paths: await assetStore.listCourseAssets(key),
  })));
  const assets = [...new Set(assetsByCourse.flatMap((entry) => entry.paths))];
  const visuals = committedVisuals(jobs, targetPath)
    .filter((asset) => assetsByCourse.some((entry) => validateAssetMetadata(assetStore, asset, entry.courseAssetKey)))
    .filter((asset) => assets.includes(asset.path) && /^\.(?:png|jpe?g|webp)$/i.test(path.extname(asset.path)));

  const candidateAttachmentPath = attachmentNotePath(targetPath);
  let attachmentPath = null;
  let attachmentRemoved = false;
  let attachmentStripped = false;
  if (selectedPolicy === RETENTION_POLICY.RETAIN_INDEX && visuals.length) {
    attachmentPath = candidateAttachmentPath;
    if (typeof upsertAttachmentNote !== 'function') throw new Error('课程附件索引没有可用的笔记写入器');
    await upsertAttachmentNote(attachmentPath, buildAttachmentSection(courseTitle || path.basename(targetPath, '.md'), visuals));
  } else if (selectedPolicy === RETENTION_POLICY.CLEANUP && typeof removeAttachmentNote === 'function') {
    const outcome = await removeAttachmentNote(candidateAttachmentPath);
    attachmentRemoved = Boolean(outcome?.removed);
    attachmentStripped = Boolean(outcome?.stripped);
  }

  const references = assetReferences(referencedPaths);
  for (const assetPath of recoverableJobAssetPaths(allJobs, keys)) references.add(assetPath);
  if (selectedPolicy === RETENTION_POLICY.RETAIN_INDEX) {
    for (const asset of visuals) references.add(normalizeVaultPath(asset.path));
  }
  const removed = [];
  const failed = [];
  const skipped = [];
  for (const entry of assetsByCourse) {
    const candidates = [];
    for (const assetPath of entry.paths) {
      if (references.has(normalizeVaultPath(assetPath))) continue;
      if (!isGeneratedCourseAsset(assetPath)) {
        skipped.push({ path: assetPath, reason: '文件类型不属于插件生成的图片或音频' });
        continue;
      }
      candidates.push(assetPath);
    }
    const result = await assetStore.removeAssets(candidates, entry.courseAssetKey);
    removed.push(...result.removed);
    failed.push(...result.failed);
    if (candidates.length && typeof assetStore.pruneEmptyCourseDir === 'function') {
      await assetStore.pruneEmptyCourseDir(entry.courseAssetKey);
    }
  }
  return {
    policy: selectedPolicy,
    removed,
    failed,
    skipped,
    retained: assets.filter((assetPath) => references.has(normalizeVaultPath(assetPath))
      || !isGeneratedCourseAsset(assetPath)),
    attachmentPath,
    attachmentRemoved,
    attachmentStripped,
  };
}

module.exports = {
  RETENTION_POLICY,
  INDEX_START,
  INDEX_END,
  normalizeVaultPath,
  collectReferencedAssetPaths,
  committedVisuals,
  recoverableJobAssetPaths,
  assetReferences,
  validateAssetMetadata,
  buildAttachmentSection,
  isGeneratedCourseAsset,
  mergeManagedSection,
  stripManagedSection,
  attachmentNotePath,
  finalizeCourseAssets,
};
