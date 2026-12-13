'use strict';

/**
 * The single source of truth for deriving course asset identity.
 *
 * This module converts media fingerprints (for example, `bilibili:BV1xx#p3` or `vault:Course/ChapterOne.mp4`)
 * into attachment-directory names. This transformation must happen in one place across the entire pipeline.
 *
 * Why this logic must be centralized (this was a real bug fix, not cosmetic cleanup):
 * The previous version normalized the identity independently in three places:
 * - PipelineCoordinator.ingest sanitized media.sourceKey using `[\\/:*?"<>|\s]+ -> _`.
 * - VisualPipelineBridge used job.courseId (the original binding.key) directly as the directory name.
 * - enrichVisuals passed the original courseId to visual-asset storage.
 * These implementations handled colons, slashes, #, and spaces differently, so assets for the same course
 * could land in different directories or even create unintended nested paths.
 * The symptom was an image present in the vault but missing from its note link; the root cause was inconsistent path identity.
 *
 * Invariants:
 * - Pure function with no I/O: the same input always produces the same output and can be called from any layer.
 * - Return one path segment with no separators and no leading dot because the value is inserted directly into a directory path.
 * - Preserve non-ASCII course names as readable source identifiers. Replacing all non-ASCII characters with underscores would
 *   collapse many different courses into the same directory; a regression test protects against this historical defect.
 * - Fall back to `course` rather than an empty string, which would produce paths such as `_assets//x.png`.
 * - Limit the directory name to 64 characters to avoid approaching Windows path-length limits.
 *   Truncation must be deterministic and operate on Unicode code points rather than bytes, or the same course could resolve to different directories.
 */

/** Maximum directory-name length in characters. 64 preserves the BV ID, part number, and a short course label. */
const MAX_KEY_LENGTH = 64;

/**
 * Characters replaced with underscores.
 *
 * Replace both categories for different reasons:
 * 1. Filesystem-reserved characters `\ / : * ? " < > |` and whitespace can cause write failures or unintended path segments.
 * 2. Obsidian wiki-link syntax characters `# ^ [ ]` must also be replaced because asset paths are embedded in
 *    `![[path]]`. Replacing only the colon in `bilibili:BV1xx#p3` would produce `bilibili_BV1xx#p3`,
 *    where Obsidian interprets the suffix after # as a heading anchor, so the embed points to
 *    a heading named p3 inside a note named bilibili_BV1xx. The image never appears and no error is reported.
 *    The caret marks block references, and square brackets break nested links; they must also be replaced.
 */
const UNSAFE = /[\\/:*?"<>|#^[\]]+|\s+/g;

/**
 * @param {string} sourceKey Media fingerprint, for example `bilibili:BV1xx#p3`.
 * @returns {string} Stable identifier that can be used directly as one directory-name segment.
 */
function courseAssetKey(sourceKey) {
  const raw = String(sourceKey ?? '').trim();
  if (!raw) return 'course';
  const cleaned = raw
    .replace(UNSAFE, '_')
    .replace(/_{2,}/g, '_')
    // A leading dot creates a hidden directory, and a trailing dot is invalid on Windows.
    .replace(/^[._]+/, '')
    .replace(/[._]+$/, '');
  if (!cleaned) return 'course';
  // Truncate by Unicode code point. Cutting UTF-16 code units can split emoji or rare characters into an unpaired surrogate,
  // and some filesystems reject filenames containing unpaired surrogates.
  const chars = Array.from(cleaned);
  return chars.length > MAX_KEY_LENGTH ? chars.slice(0, MAX_KEY_LENGTH).join('') : cleaned;
}

module.exports = { courseAssetKey, MAX_KEY_LENGTH };
