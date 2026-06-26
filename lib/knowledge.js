// Knowledge base: upload files -> convert to Markdown (markitdown-ts) -> store.
// Used both for the "Tri thức" tab CRUD and for injecting context into Groq.

import path from "node:path";
import { MarkItDown } from "markitdown-ts";
import {
  getAllKnowledgeFiles,
  getKnowledgeFileById,
  getKnowledgeFilesByIds,
  createKnowledgeFile,
  deleteKnowledgeFile,
} from "./db.js";

const ALLOWED_EXTS = new Set([".txt", ".md", ".pdf", ".doc", ".docx"]);
const MAX_SIZE = 10 * 1024 * 1024; // 10MB
const PREVIEW_LIMIT = 200000; // chars
// Total knowledge chars injected per request. Vietnamese tokenizes at roughly
// ~1 token/char on the Groq llama tokenizer, so 16k chars blew past the free
// tier's 12k tokens-per-minute limit (-> HTTP 413). Keep this well under it so
// system prompt + knowledge + message all fit in one minute's budget.
const AI_DEFAULT_MAX = 2500; // chars total (small files pinned in full, big files share the rest)
const PIN_FULL_UNDER = 2000; // files this small (e.g. the Shopee-link list) are injected WHOLE, never cut

const markitdown = new MarkItDown();

export function isAllowedExt(ext) {
  return ALLOWED_EXTS.has(String(ext || "").toLowerCase());
}

export function getAllowedExts() {
  return [...ALLOWED_EXTS];
}

/**
 * Convert an uploaded file buffer to Markdown text.
 *  - .txt / .md  -> read UTF-8 directly
 *  - others      -> markitdown.convertBuffer (.doc falls back to .docx)
 * Throws if the format is unsupported or the result is empty.
 */
export async function fileToMarkdown(buffer, originalName) {
  const ext = path.extname(originalName || "").toLowerCase();
  if (!isAllowedExt(ext)) {
    throw new Error(`Định dạng không hỗ trợ: ${ext || "(không rõ)"} (chỉ .txt .md .pdf .doc .docx)`);
  }
  if (buffer.length > MAX_SIZE) {
    throw new Error("File quá lớn (tối đa 10MB).");
  }

  if (ext === ".txt" || ext === ".md") {
    const text = buffer.toString("utf8").trim();
    if (!text) throw new Error("File rỗng.");
    return { contentMd: text, fileExt: ext };
  }

  // .doc is attempted as .docx (mammoth handles docx).
  const convExt = ext === ".doc" ? ".docx" : ext;
  let result;
  try {
    result = await markitdown.convertBuffer(buffer, { file_extension: convExt });
  } catch (err) {
    throw new Error(`Không chuyển được sang Markdown: ${err?.message || err}`);
  }
  const md = (result?.markdown || result?.text_content || "").trim();
  if (!md) throw new Error("Không trích xuất được nội dung từ file.");
  return { contentMd: md, fileExt: ext };
}

export function listFiles() {
  return getAllKnowledgeFiles();
}

export async function addFile(buffer, originalName) {
  const { contentMd, fileExt } = await fileToMarkdown(buffer, originalName);
  return createKnowledgeFile({
    originalName: originalName || "untitled",
    fileExt,
    contentMd,
    fileSize: buffer.length,
  });
}

export function removeFile(id) {
  return deleteKnowledgeFile(id);
}

/** Preview a stored file (content capped at PREVIEW_LIMIT chars). */
export function getFileContent(id) {
  const file = getKnowledgeFileById(id);
  if (!file) return null;
  let contentMd = file.contentMd || "";
  let truncated = false;
  if (contentMd.length > PREVIEW_LIMIT) {
    contentMd = contentMd.slice(0, PREVIEW_LIMIT);
    truncated = true;
  }
  return { ...file, contentMd, truncated };
}

/**
 * Build the KNOWLEDGE block injected into the Groq system prompt.
 * maxChars is split evenly across the selected files; long files are cut.
 * Returns "" when no usable content.
 */
export function getContentsForAi(fileIds, maxChars = AI_DEFAULT_MAX) {
  const files = getKnowledgeFilesByIds(fileIds);
  if (!files.length) return "";

  // Keep only non-empty docs.
  const docs = files
    .map((f) => ({ name: f.originalName, content: String(f.contentMd || "").trim() }))
    .filter((d) => d.content);
  if (!docs.length) return "";

  // Pin small files (e.g. the Shopee-link list) in FULL first — a tiny but
  // critical file must never be starved by the proportional split (that bug
  // truncated the link list and made the model invent fake links). Big files
  // then share whatever budget is left, proportionally to their size.
  const pinned = docs.filter((d) => d.content.length <= PIN_FULL_UNDER);
  const big = docs.filter((d) => d.content.length > PIN_FULL_UNDER);
  const pinnedLen = pinned.reduce((s, d) => s + d.content.length, 0);
  const remaining = Math.max(0, maxChars - pinnedLen);
  const bigTotal = big.reduce((s, d) => s + d.content.length, 0);

  const blocks = [];
  for (const d of pinned) {
    blocks.push(`--- Nguồn nội bộ ---\n${d.content}`);
  }
  for (const d of big) {
    const budget =
      bigTotal <= remaining
        ? d.content.length
        : Math.max(400, Math.floor((d.content.length / bigTotal) * remaining));
    let content = d.content;
    if (content.length > budget) content = content.slice(0, budget) + "\n...[đã cắt bớt]";
    blocks.push(`--- Nguồn nội bộ ---\n${content}`);
  }

  return (
    "KHO TRI THỨC (chỉ dùng thông tin dưới đây khi trả lời, không bịa):\n\n" +
    blocks.join("\n\n")
  );
}

export const KNOWLEDGE_LIMITS = { MAX_SIZE, PREVIEW_LIMIT, ALLOWED_EXTS: [...ALLOWED_EXTS] };
